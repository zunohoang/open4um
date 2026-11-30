import { GoogleGenAI } from '@google/genai'
import { setTimeout as sleep } from 'node:timers/promises'
import { env } from '@/config/env'
import { buildSlideComponents } from '@/constants/theme-options'
import { logger } from '@/lib/logger'
import { getFault } from '@/services/qa.service'
import {
  generateWithClaude,
  isClaudeConnectionError,
  isClaudeModel
} from '@/services/claude.client'
import { requestContext } from '@/middlewares/requestContext.middleware'
import { AppError } from '@/utils/AppError'
import {
  applySlideColorPatch,
  extractRequestedHintLabel,
  isShortHintAdditionRequest,
  isStyleOnlyRequest,
  mergeShortHintIntoSlide,
  preserveSlideComponents,
  targetsCurrentSlide
} from '@/utils/aiSlideMerge'
import {
  getAiReadableSlideContext,
  isExplicitChatOnlyRequest
} from '@/utils/aiChatContext'

const DEFAULT_AI_MODEL = env.GEMINI_MODEL || 'gemini-2.0-flash'
/** Giới hạn từng lượt gọi; thời hạn toàn yêu cầu do withAiRequest kiểm soát. */
export const AI_CALL_TIMEOUT_MS =
  env.AI_REQUEST_TIMEOUT_MS >= 65_000
    ? 60_000
    : Math.max(
        250,
        Math.floor(
          (env.AI_REQUEST_TIMEOUT_MS -
            Math.min(1500, env.AI_REQUEST_TIMEOUT_MS / 4)) /
            2
        )
      )

const getAiClient = (): GoogleGenAI => {
  const apiKey = env.GEMINI_API_KEY
  if (!apiKey) {
    logger.error({ err: 'Thiếu API key.' }, 'ai.getAiClient failed')
    throw new AppError(
      'Tính năng hiện chưa khả dụng. Vui lòng liên hệ quản trị viên.',
      503
    )
  }

  const options: {
    apiKey: string
    httpOptions: {
      baseUrl?: string
      timeout: number
    }
  } = {
    apiKey,
    // Một lần gọi treo quá lâu thì bỏ để còn thử lại hoặc chuyển model dự phòng.
    httpOptions: { timeout: AI_CALL_TIMEOUT_MS }
  }

  if (env.GEMINI_BASE_URL) {
    options.httpOptions.baseUrl = env.GEMINI_BASE_URL
  }

  return new GoogleGenAI(options)
}

type GenerateContentParams = Parameters<
  GoogleGenAI['models']['generateContent']
>[0]

/** Mã HTTP tạm thời từ nhà cung cấp AI, đáng thử lại. */
// 529: Claude báo quá tải.
const RETRYABLE_AI_STATUS = new Set([408, 429, 500, 502, 503, 504, 529])
/** Số lần gọi tối đa cho mỗi model (lần đầu + thử lại). */
export const AI_ATTEMPTS_PER_MODEL = 2
const AI_RETRY_DELAY_MS = Math.min(
  1500,
  Math.floor(env.AI_REQUEST_TIMEOUT_MS / 4)
)

export const AI_BUSY_MESSAGE =
  'Dịch vụ AI đang quá tải, vui lòng thử lại sau ít phút.'
export const AI_INVALID_OUTPUT_MESSAGE =
  'AI trả về nội dung không hợp lệ. Vui lòng thử lại; yêu cầu này không bị tính credit.'

class EmptyAiResponseError extends Error {
  constructor() {
    super('Không nhận được nội dung từ AI')
    this.name = 'EmptyAiResponseError'
  }
}

/** Nội dung AI sai cấu trúc; được thử lại như JSON hỏng, message là thông báo cho người dùng. */
export class InvalidAiOutputError extends SyntaxError {
  constructor(message = AI_INVALID_OUTPUT_MESSAGE) {
    super(message)
    this.name = 'InvalidAiOutputError'
  }
}

/** Nội dung giả cho fault QA ai_invalid_output (TC-1607), theo từng tác vụ. */
const MISSING_FIELDS_SAMPLE: Record<string, string> = {
  'ai.generateOutline': '{"title":"X"}',
  'ai.refineOutline': '{"title":"X"}',
  'ai.generateSlides': '{}',
  'ai.chatAndProposeSlideEdit': '{"reply":"ok"}',
  'ai.editSelectedText': '{"reply":"ok"}'
}
const invalidOutputSample = (
  kind: 'bad_json' | 'missing_fields' | 'empty',
  label: string
) =>
  kind === 'empty'
    ? ''
    : kind === 'bad_json'
      ? '{"title": "Bài giảng", "sections": ['
      : (MISSING_FIELDS_SAMPLE[label] ?? '{}')

const describeAiResponse = (response: any) => {
  const candidate = response?.candidates?.[0]
  return {
    finishReason: candidate?.finishReason,
    blockReason: response?.promptFeedback?.blockReason,
    candidates: Array.isArray(response?.candidates)
      ? response.candidates.length
      : 0,
    usage: response?.usageMetadata
  }
}

const isRetryableAiError = (err: unknown): boolean => {
  if (
    err instanceof EmptyAiResponseError ||
    err instanceof SyntaxError ||
    isClaudeConnectionError(err)
  )
    return true
  const status = (err as { status?: unknown })?.status
  if (typeof status === 'number') return RETRYABLE_AI_STATUS.has(status)
  const code = (err as { code?: unknown })?.code
  if (
    typeof code === 'string' &&
    [
      'ECONNRESET',
      'ETIMEDOUT',
      'UND_ERR_SOCKET',
      'UND_ERR_CONNECT_TIMEOUT'
    ].includes(code)
  ) {
    return true
  }
  // Hết thời gian chờ (AbortError) hoặc mất kết nối giữa chừng ("fetch failed").
  const name = (err as { name?: unknown })?.name
  const message = String((err as { message?: unknown })?.message ?? '')
  return (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    /fetch failed|aborted|timed? ?out/i.test(message)
  )
}

/**
 * Gọi AI và trả về text khác rỗng.
 * - Thử lại khi AI trả rỗng hoặc lỗi tạm thời (408/429/5xx, mất kết nối).
 * - Hết lượt ở model chính thì chuyển sang GEMINI_FALLBACK_MODEL (nếu có).
 * - Lỗi không tạm thời (vd 400, 401) được ném ra ngay.
 * - `validate` ném InvalidAiOutputError khi nội dung sai cấu trúc -> thử lại như JSON hỏng.
 * - Hết mọi lượt: ném AppError 502 nếu lỗi cuối là nội dung không hợp lệ, ngược lại 503 quá tải.
 */
export const generateTextWithRetry = async (
  ai: GoogleGenAI,
  params: GenerateContentParams,
  label: string,
  delayMs: number = AI_RETRY_DELAY_MS,
  validate?: (text: string) => void
): Promise<string> => {
  const signal = params.config?.abortSignal
  signal?.throwIfAborted()
  const context = requestContext.getStore()
  if (context?.aiDelayMs) {
    const delay = context.aiDelayMs
    context.aiDelayMs = undefined
    await sleep(delay, undefined, { signal })
  }
  const userId = context?.userId
  const models = [params.model, env.GEMINI_FALLBACK_MODEL].filter(
    (m, i, all): m is string => Boolean(m) && all.indexOf(m) === i
  )

  let invalidMessage: string | undefined
  for (const model of models) {
    for (let attempt = 1; attempt <= AI_ATTEMPTS_PER_MODEL; attempt++) {
      try {
        signal?.throwIfAborted()
        const fault = await getFault('ai_error', userId)
        signal?.throwIfAborted()
        if (fault)
          throw Object.assign(new Error('Simulated provider error'), {
            status: fault.status
          })
        const response = isClaudeModel(model)
          ? await generateWithClaude({ ...params, model }, AI_CALL_TIMEOUT_MS)
          : await ai.models.generateContent({ ...params, model })
        signal?.throwIfAborted()
        const invalidFault = await getFault('ai_invalid_output', userId)
        const text = invalidFault
          ? invalidOutputSample(invalidFault.kind, label)
          : response.text
        if (text && text.trim()) {
          if (params.config?.responseMimeType === 'application/json')
            safeParseAiJson(text)
          validate?.(text)
          return text
        }
        logger.warn(
          { model, attempt, ...describeAiResponse(response) },
          `${label}: AI trả về rỗng`
        )
        throw new EmptyAiResponseError()
      } catch (err) {
        signal?.throwIfAborted()
        if (!isRetryableAiError(err)) throw err
        invalidMessage =
          err instanceof InvalidAiOutputError
            ? err.message
            : err instanceof SyntaxError
              ? AI_INVALID_OUTPUT_MESSAGE
              : undefined
        if (!(err instanceof EmptyAiResponseError)) {
          logger.warn(
            {
              model,
              attempt,
              status: (err as { status?: unknown })?.status,
              message: String((err as Error)?.message ?? err).slice(0, 300)
            },
            `${label}: lỗi tạm thời từ AI`
          )
        }
        const lastAttempt =
          attempt === AI_ATTEMPTS_PER_MODEL &&
          model === models[models.length - 1]
        if (!lastAttempt && delayMs > 0)
          await sleep(delayMs * attempt, undefined, { signal })
      }
    }
  }

  logger.error({ models }, `${label} failed: hết lượt thử AI`)
  if (invalidMessage) throw new AppError(invalidMessage, 502)
  throw new AppError(AI_BUSY_MESSAGE, 503)
}

/**
 * Phân tích cú pháp JSON từ phản hồi AI với khả năng tự động xử lý và phục hồi lỗi:
 * 1. Bóc tách markdown code blocks và text thừa xung quanh ({ ... } hoặc [ ... ]).
 * 2. Tự động escape các ký tự điều khiển (unescaped literal newlines \n, \r, \t) bên trong string literals.
 * 3. Tự động thêm nháy kép cho unquoted keys (vd: description: "..." -> "description": "...").
 * 4. Xóa bỏ trailing commas (vd: , } hoặc , ]).
 */
export const safeParseAiJson = <T>(rawText: string): T => {
  if (!rawText || !rawText.trim()) {
    throw new Error('Chuỗi phản hồi từ AI rỗng')
  }

  let text = rawText.trim()

  text = text
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()

  const firstBrace = text.indexOf('{')
  const firstBracket = text.indexOf('[')
  let startIndex = -1
  let endIndex = -1

  if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) {
    startIndex = firstBrace
    endIndex = text.lastIndexOf('}')
  } else if (firstBracket !== -1) {
    startIndex = firstBracket
    endIndex = text.lastIndexOf(']')
  }

  if (startIndex !== -1 && endIndex !== -1 && endIndex > startIndex) {
    text = text.substring(startIndex, endIndex + 1)
  }

  try {
    return JSON.parse(text) as T
  } catch {
    // Tiếp tục phục hồi
  }

  let sanitized = ''
  let inString = false
  let isEscaped = false

  for (let i = 0; i < text.length; i++) {
    const char = text[i]

    if (inString) {
      if (isEscaped) {
        sanitized += char
        isEscaped = false
      } else if (char === '\\') {
        sanitized += char
        isEscaped = true
      } else if (char === '"') {
        sanitized += char
        inString = false
      } else if (char === '\n') {
        sanitized += '\\n'
      } else if (char === '\r') {
        sanitized += '\\r'
      } else if (char === '\t') {
        sanitized += '\\t'
      } else if (char.charCodeAt(0) < 32) {
        // bỏ qua control char
      } else {
        sanitized += char
      }
    } else {
      if (char === '"') {
        inString = true
      }
      sanitized += char
    }
  }

  try {
    return JSON.parse(sanitized) as T
  } catch {
    // Tiếp tục phục hồi unquoted keys và trailing commas
  }

  try {
    const fixedKeys = sanitized
      .replace(/([{,]\s*)([a-zA-Z0-9_$]+)\s*:/g, '$1"$2":')
      .replace(/,\s*([}\]])/g, '$1')
    return JSON.parse(fixedKeys) as T
  } catch {
    // Provider output is data. Retry a malformed response with the same request budget.
    throw new SyntaxError('Phản hồi AI không phải JSON hợp lệ')
  }
}

export interface OutlineSection {
  heading: string
  bullets: string[]
}

export interface GeneratedOutline {
  title: string
  sections: OutlineSection[]
}

const requireOutline = (text: string, needTitle: boolean) => {
  const parsed = safeParseAiJson<Partial<GeneratedOutline>>(text)
  if (
    (needTitle && !String(parsed.title ?? '').trim()) ||
    !Array.isArray(parsed.sections) ||
    !parsed.sections.some((s) => String(s?.heading ?? '').trim())
  )
    throw new InvalidAiOutputError()
}

/**
 * Sinh dàn ý bài giảng từ prompt.
 */
export const generateOutlineFromPrompt = async (
  prompt: string,
  signal?: AbortSignal
): Promise<GeneratedOutline> => {
  const ai = getAiClient()

  try {
    const systemInstruction =
      'Bạn là một trợ lý AI chuyên nghiệp về thiết kế bài giảng và slide thuyết trình. ' +
      'Hãy phân tích chủ đề của người dùng và tạo một dàn ý bài giảng có cấu trúc logic gồm từ 3 đến 6 chương/phần chính (sections). ' +
      'Mỗi phần cần có tiêu đề rõ ràng (heading, không ghi số thứ tự ở đầu tiêu đề như "1." hay "Chương 1:") và từ 2 đến 4 ý chính (bullets) súc tích, bao quát các điểm trọng tâm của chương đó. ' +
      'Phản hồi BẮT BUỘC phải là JSON hợp lệ theo đúng cấu trúc: { "title": string, "sections": [ { "heading": string, "bullets": string[] } ] }.'

    const userContent = `Hãy tạo dàn ý bài giảng chi tiết, logic và hấp dẫn cho chủ đề sau:\n"${prompt}"`

    const rawText = await generateTextWithRetry(
      ai,
      {
        model: DEFAULT_AI_MODEL,
        contents: userContent,
        config: {
          abortSignal: signal,
          systemInstruction,
          temperature: 0.7,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              title: { type: 'STRING' },
              sections: {
                type: 'ARRAY',
                items: {
                  type: 'OBJECT',
                  properties: {
                    heading: { type: 'STRING' },
                    bullets: {
                      type: 'ARRAY',
                      items: { type: 'STRING' }
                    }
                  },
                  required: ['heading', 'bullets']
                }
              }
            },
            required: ['title', 'sections']
          }
        }
      },
      'ai.generateOutline',
      undefined,
      (text) => requireOutline(text, true)
    )

    const parsed = safeParseAiJson<GeneratedOutline>(rawText)

    return {
      title: parsed.title.trim(),
      sections: parsed.sections.map((s) => ({
        heading: s.heading || 'Nội dung',
        bullets: Array.isArray(s.bullets)
          ? s.bullets.map(String).filter(Boolean)
          : []
      }))
    }
  } catch (err) {
    if (signal?.aborted) throw signal.reason
    if (err instanceof AppError) throw err
    logger.error({ err }, 'ai.generateOutline failed')
    throw new AppError(
      'Dịch vụ này tạm thời bị gián đoạn. Vui lòng thử lại sau.',
      502
    )
  }
}

/**
 * Tinh chỉnh lại dàn ý dựa trên Feedback của người dùng.
 */
export const refineOutlineWithFeedback = async (
  currentOutline: GeneratedOutline,
  originalPrompt: string,
  feedback: string,
  signal?: AbortSignal
): Promise<GeneratedOutline> => {
  const ai = getAiClient()

  try {
    const systemInstruction =
      'Bạn là một trợ lý AI chuyên nghiệp về thiết kế bài giảng và slide thuyết trình. ' +
      'Nhiệm vụ của bạn là nhận vào chủ đề bài giảng, dàn ý hiện tại và ý kiến góp ý điều chỉnh của người dùng, ' +
      'sau đó cập nhật và hoàn thiện lại dàn ý có cấu trúc logic gồm từ 3 đến 6 chương/phần chính (sections). ' +
      'Mỗi phần cần có tiêu đề rõ ràng (heading, không ghi số thứ tự ở đầu như "1." hay "Chương 1:") và từ 2 đến 4 ý chính (bullets) súc tích. ' +
      'Phản hồi BẮT BUỘC phải là JSON hợp lệ theo đúng cấu trúc: { "title": string, "sections": [ { "heading": string, "bullets": string[] } ] }.'

    const outlineSummary = currentOutline.sections
      .map(
        (sec, idx) =>
          `Phần ${idx + 1}: ${sec.heading}\nÝ chính: ${sec.bullets.join('; ')}`
      )
      .join('\n\n')

    const userContent =
      `Chủ đề bài giảng ban đầu: "${originalPrompt}"\n` +
      `Tiêu đề hiện tại: "${currentOutline.title}"\n\n` +
      `Dàn ý hiện tại:\n${outlineSummary}\n\n` +
      `Ý kiến / Yêu cầu điều chỉnh của người dùng:\n"${feedback}"\n\n` +
      'Hãy cập nhật và tinh chỉnh lại dàn ý theo đúng ý kiến đóng góp của người dùng.'

    const rawText = await generateTextWithRetry(
      ai,
      {
        model: DEFAULT_AI_MODEL,
        contents: userContent,
        config: {
          abortSignal: signal,
          systemInstruction,
          temperature: 0.7,
          responseMimeType: 'application/json'
        }
      },
      'ai.refineOutline',
      undefined,
      (text) => requireOutline(text, false)
    )

    const parsed = safeParseAiJson<GeneratedOutline>(rawText)

    return {
      title: parsed.title?.trim() || currentOutline.title,
      sections: (parsed.sections || []).map((s) => ({
        heading: s.heading || 'Nội dung',
        bullets: Array.isArray(s.bullets)
          ? s.bullets.map(String).filter(Boolean)
          : []
      }))
    }
  } catch (err) {
    if (signal?.aborted) throw signal.reason
    if (err instanceof AppError) throw err
    logger.error({ err }, 'ai.refineOutline failed')
    throw new AppError(
      'Dịch vụ này tạm thời bị gián đoạn. Vui lòng thử lại sau.',
      502
    )
  }
}

export interface GeneratedContentItem {
  title: string
  description: string
  tag?: string
  stat?: string
}

export interface GeneratedSlideData {
  header?: string
  title: string
  subtitle?: string
  footer?: string
  contentLayout?:
    'cards' | 'steps' | 'callout' | 'icon-list' | 'two-column' | 'standard'
  contentItems?: GeneratedContentItem[]
  bullets: string[]
  layout?: 'standard' | 'two-column' | 'quote' | 'headline'
  titleAlign?: 'left' | 'center' | 'right'
  titleSize?: 'sm' | 'md' | 'lg' | 'xl'
  bulletStyle?: 'disc' | 'decimal' | 'dash' | 'none'
  speakerNotes?: string
}

/** Lấy mảng slide (có tiêu đề hoặc nội dung) từ các dạng JSON AI hay trả về. */
const extractGeneratedSlides = (text: string): GeneratedSlideData[] => {
  const parsed = safeParseAiJson<
    Record<string, unknown> | GeneratedSlideData[]
  >(text)
  const list = Array.isArray(parsed)
    ? parsed
    : [
        parsed.slides,
        parsed.data,
        (parsed.presentation as Record<string, unknown> | undefined)?.slides
      ].find(Array.isArray)
  return ((list as GeneratedSlideData[] | undefined) ?? []).filter(
    (s) =>
      s &&
      typeof s === 'object' &&
      Boolean(
        String(s.title ?? '').trim() ||
        (Array.isArray(s.contentItems) && s.contentItems.length) ||
        (Array.isArray(s.bullets) && s.bullets.length)
      )
  )
}

/**
 * Sinh danh sách slide chi tiết từ dàn ý và prompt ban đầu (Giai đoạn 2).
 * Mỗi chương/section trong outline sẽ được AI mở rộng thành 2-3 slide có chiều sâu sư phạm,
 * hỗ trợ header/footer page và luân chuyển linh hoạt giữa các bố cục: headline, quote, two-column, standard.
 */
export const generateSlidesFromOutline = async (
  outline: GeneratedOutline,
  prompt: string,
  signal?: AbortSignal
): Promise<Array<Record<string, unknown>>> => {
  const ai = getAiClient()

  try {
    const systemInstruction =
      'Bạn là một chuyên gia sư phạm và nhà thiết kế bài giảng trình chiếu chuyên nghiệp hàng đầu. ' +
      'Nhiệm vụ của bạn là nhận vào dàn ý bài giảng (tiêu đề và các chương chính) cùng chủ đề của người dùng, ' +
      'sau đó phát triển thành một bộ bài giảng (slides) hoàn chỉnh, trực quan, đặc sắc và có chiều sâu sư phạm.\n\n' +
      'Quy chuẩn cấu trúc bài giảng:\n' +
      '1. Slide mở đầu (Intro): Tiêu đề lớn, câu hỏi kích thích tư duy hoặc phụ đề truyền cảm hứng, layout "headline", không cần header.\n' +
      '2. Các slides nội dung chính: Với MỖI chương trong dàn ý, triển khai 2 đến 3 slides chi tiết. BẮT BUỘC AI PHẢI PHÂN TÍCH BẢN CHẤT NỘI DUNG ĐỂ CHỦ ĐỘNG CHỌN LAYOUT ẤN TƯỢNG, LUÂN CHUYỂN LINH HOẠT giữa 7 dạng bố cục trực quan sau (TUYỆT ĐỐI KHÔNG dùng quote):\n' +
      '   - "split-highlight": Bố cục bất đối xứng hiện đại! Cột trái là 1 khối thẻ Hero lớn chiếm 45% nổi bật viền nhấn màu chủ đạo (dành cho luận điểm trọng tâm cốt lõi); Cột phải là 2 thẻ con nhỏ xếp chồng giải thích bổ trợ.\n' +
      '   - "metrics-grid": Bố cục số liệu / thống kê ấn tượng! Gồm 2 đến 3 khối hộp hiển thị con số đo lường khổng lồ (cung cấp trường "stat" như 85%, 3.5X, 10M+, 24/7) kèm tiêu đề và phân tích bên dưới.\n' +
      '   - "quad-grid": Lưới 4 ô thẻ 2x2 cân xứng hoàn hảo! Dành cho nội dung có 4 yếu tố, 4 góc nhìn, mô hình SWOT, 4 giai đoạn hoặc 4 nguyên tắc.\n' +
      '   - "horizontal-rows": 3 thanh thẻ dài nằm ngang xếp tầng từ trên xuống, mỗi thanh có huy hiệu thứ tự ở đầu, tiêu đề và giải thích trải rộng.\n' +
      '   - "two-column": 2 khối cột chữ nhật bo góc cân đối đối xứng (50-50), dành cho phân tích so sánh, đối chiếu (Ưu vs Nhược, Lý thuyết vs Thực tế).\n' +
      '   - "steps": Quy trình các bước thực hiện tuần tự 01, 02, 03 có huy hiệu số bước nổi bật, dành cho hướng dẫn kỹ thuật, luồng xử lý, lộ trình triển khai.\n' +
      '   - "cards": 3 thẻ chữ nhật đứng song song (Cards Grid kinh điển), dành cho các tính năng, đặc điểm hoặc mô đun kiến thức thông thường.\n' +
      '   Mỗi slide có thể có "header" (ví dụ: "CHƯƠNG 01 • TỔNG QUAN", "PHẦN 02 • THỰC HÀNH") và "footer" để định hình phong cách.\n' +
      '3. BẮT BUỘC VỀ DỮ LIỆU NỘI DUNG (QUAN TRỌNG NHẤT - KHÔNG ĐƯỢC BỎ TRỐNG):\n' +
      '   - MỌI slide nội dung (trừ slide mở đầu headline) BẮT BUỘC PHẢI CÓ TỪ 2 ĐẾN 4 PHẦN TỬ TRONG "contentItems" VÀ "bullets".\n' +
      '   - TUYỆT ĐỐI KHÔNG ĐƯỢC trả về mảng rỗng [] hay null cho contentItems hay bullets.\n' +
      '   - Mỗi phần tử trong "contentItems" phải có "title" (tiêu đề khối súc tích từ 3 đến 7 từ) và "description" (nội dung phân tích cô đọng chuẩn slide từ 15 đến 25 từ, đi thẳng vào trọng tâm, TUYỆT ĐỐI KHÔNG viết đoạn văn dài lê thê làm tràn hộp thẻ slide).\n' +
      '   - Với layout "split-highlight", "cards", "horizontal-rows", "steps": bắt buộc sinh 3 items.\n' +
      '   - Với layout "two-column": bắt buộc sinh 2 items đối chiếu.\n' +
      '   - Với layout "quad-grid": bắt buộc sinh 4 items (mỗi item description tối đa 15 từ).\n' +
      '   - Với layout "metrics-grid": bắt buộc sinh 2-3 items có "stat" (chỉ số, độ phức tạp Big-O, phần trăm hoặc số lượng) kèm "title" và "description".\n' +
      '4. Slide tổng kết (Summary): Đúc kết các điểm then chốt cần ghi nhớ (Key takeaways).\n\n' +
      'Mỗi slide trả về các trường:\n' +
      '- header: Nhãn chương mục ở đầu trang (hoặc để trống "").\n' +
      '- title: Tiêu đề súc tích, rõ ràng.\n' +
      '- subtitle: Phụ đề bổ trợ (nếu cần).\n' +
      '- footer: Chân trang (hoặc để trống "").\n' +
      '- layout: "split-highlight" | "metrics-grid" | "quad-grid" | "horizontal-rows" | "two-column" | "steps" | "cards" | "headline".\n' +
      '- contentItems: Bắt buộc mảng 2-4 phần tử { title: string, description: string, stat?: string, tag?: string } chứa đầy đủ kiến thức.\n' +
      '- bullets: Bắt buộc mảng 2-4 câu tóm tắt ý chính.\n' +
      '- titleAlign: "left" | "center".\n' +
      '- titleSize: "sm" | "md" | "lg" | "xl".\n' +
      '- bulletStyle: "disc" | "decimal" | "dash".\n' +
      '- speakerNotes: Lời thoại giảng dạy cho giảng viên.\n\n' +
      'BẮT BUỘC: Phản hồi duy nhất 1 JSON object chuẩn có thuộc tính "slides" là danh sách các slide. Không chèn ký tự xuống dòng thô bên trong các giá trị chuỗi.'

    const outlineSummary = outline.sections
      .map(
        (sec, idx) =>
          `Phần ${idx + 1}: ${sec.heading}\nCác ý chính: ${sec.bullets.join('; ')}`
      )
      .join('\n\n')

    const userContent =
      `Chủ đề yêu cầu ban đầu: "${prompt || outline.title}"\n` +
      `Tiêu đề bài giảng: "${outline.title}"\n\n` +
      `Dàn ý các chương/phần chính:\n${outlineSummary}\n\n` +
      'Hãy phát triển thành một bộ slide trực quan, sinh động với các bố cục đặc sắc đa dạng (hero highlight, metrics, quad grid, horizontal rows, cards, steps).\n' +
      'LƯU Ý ĐẶC BIỆT: Tất cả các slide nội dung đều phải được viết đầy đủ nội dung chi tiết vào mảng contentItems và bullets, tuyệt đối không để mảng rỗng!'

    const rawText = await generateTextWithRetry(
      ai,
      {
        model: DEFAULT_AI_MODEL,
        contents: userContent,
        config: {
          abortSignal: signal,
          systemInstruction,
          temperature: 0.7,
          maxOutputTokens: 8192,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              slides: {
                type: 'ARRAY',
                items: {
                  type: 'OBJECT',
                  properties: {
                    header: { type: 'STRING' },
                    title: { type: 'STRING' },
                    subtitle: { type: 'STRING' },
                    footer: { type: 'STRING' },
                    layout: {
                      type: 'STRING',
                      enum: [
                        'split-highlight',
                        'metrics-grid',
                        'quad-grid',
                        'horizontal-rows',
                        'two-column',
                        'steps',
                        'cards',
                        'headline'
                      ]
                    },
                    contentItems: {
                      type: 'ARRAY',
                      items: {
                        type: 'OBJECT',
                        properties: {
                          title: { type: 'STRING' },
                          description: { type: 'STRING' },
                          stat: { type: 'STRING' },
                          tag: { type: 'STRING' }
                        },
                        required: ['title', 'description']
                      }
                    },
                    bullets: {
                      type: 'ARRAY',
                      items: { type: 'STRING' }
                    },
                    titleAlign: { type: 'STRING' },
                    titleSize: { type: 'STRING' },
                    bulletStyle: { type: 'STRING' },
                    speakerNotes: { type: 'STRING' }
                  },
                  required: ['title', 'layout', 'contentItems', 'bullets']
                }
              }
            },
            required: ['slides']
          }
        }
      },
      'ai.generateSlides',
      undefined,
      (text) => {
        if (extractGeneratedSlides(text).length === 0)
          throw new InvalidAiOutputError()
      }
    )

    const rawSlides = extractGeneratedSlides(rawText)

    return rawSlides.map((s) => ({
      id: `slide-${crypto.randomUUID()}`,
      header: s.header || '',
      title: s.title || 'Slide nội dung',
      subtitle: s.subtitle || '',
      footer: s.footer || '',
      bullets: Array.isArray(s.bullets) ? s.bullets : [],
      contentItems: Array.isArray(s.contentItems) ? s.contentItems : undefined,
      layout: s.layout || s.contentLayout || 'cards',
      titleAlign:
        s.titleAlign ||
        (s.layout === 'headline' || s.layout === 'quote' ? 'center' : 'left'),
      titleSize: s.titleSize || (s.layout === 'headline' ? 'xl' : 'md'),
      bulletStyle: s.bulletStyle || 'disc',
      components: [],
      speakerNotes: s.speakerNotes || ''
    }))
  } catch (err) {
    if (signal?.aborted) throw signal.reason
    if (err instanceof AppError) throw err
    logger.error({ err }, 'ai.generateSlides failed')
    throw new AppError(
      'Dịch vụ này tạm thời bị gián đoạn. Vui lòng thử lại sau.',
      502
    )
  }
}

export async function editSelectedText(
  action: 'rewrite' | 'shorten' | 'expand',
  content: string,
  signal?: AbortSignal
): Promise<AiChatResponse> {
  const instruction = {
    rewrite:
      'Diễn đạt lại đoạn văn bằng câu chữ khác (đổi cách dùng từ và cấu trúc câu), giữ nguyên ý, mạch lạc hơn. Không được trả lại nguyên văn',
    shorten: 'Rút gọn cho súc tích',
    expand: 'Mở rộng chi tiết'
  }[action]
  const original = content.trim()
  const looksLikeJson = (text: string) => /^[[{]/.test(text)
  try {
    const replacement = (
      await generateTextWithRetry(
        getAiClient(),
        {
          model: DEFAULT_AI_MODEL,
          contents: content,
          config: {
            abortSignal: signal,
            systemInstruction:
              instruction +
              '. Chỉ trả về văn bản thay thế cho đoạn được cung cấp, giữ nguyên ngôn ngữ.',
            temperature: action === 'rewrite' ? 0.9 : 0.5
          }
        },
        'ai.editSelectedText',
        undefined,
        (text) => {
          const result = text.trim()
          if (!result || (looksLikeJson(result) && !looksLikeJson(original)))
            throw new InvalidAiOutputError()
          // Kết quả trùng đầu vào là AI chưa làm gì: thử lại, hết lượt thì báo lỗi, không trừ credit.
          if (result === original)
            throw new InvalidAiOutputError(
              'AI chưa đưa ra cách viết khác, vui lòng thử lại. Yêu cầu này không bị tính credit.'
            )
        }
      )
    ).trim()
    return { action: 'UPDATE_CURRENT_SLIDE', replacement, reply: replacement }
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof AppError) throw error
    throw new AppError(
      'Không thể thực hiện yêu cầu AI lúc này. Vui lòng thử lại.',
      502
    )
  }
}

export interface AiChatSlideSummary {
  components?: unknown[]
  slideNumber: number
  id: string
  header?: string
  title: string
  bullets: string[]
  layout: string
  visibleText?: string[]
  contentItems?: Array<{
    title?: string
    description?: string
    stat?: string
    tag?: string
  }>
}

export interface AiChatContext {
  presentationTitle: string
  totalSlides: number
  currentSlideIndex: number
  currentSlide?: Record<string, unknown>
  surroundingSlides?: {
    prev?: Record<string, unknown>
    next?: Record<string, unknown>
  }
  slidesCatalog?: AiChatSlideSummary[]
  outlineOverview?: string
  contextSummary?: string
  selectedElement?: Record<string, unknown>
  sourceMaterial?: string
  history?: Array<{ role: 'user' | 'assistant'; text: string }>
  theme?: string
  creditBalance?: number
  pricePerSlide?: number
  maxCreatableSlides?: number
}

export type AiSlideAction =
  | 'UPDATE_CURRENT_SLIDE'
  | 'UPDATE_SLIDE'
  | 'CREATE_SLIDE'
  | 'BATCH_CHANGES'
  | 'CHAT_ONLY'

export interface AiSlideProposal {
  id?: string
  action: 'CREATE_SLIDE' | 'UPDATE_SLIDE'
  targetSlideIndex: number
  proposedSlide: Record<string, unknown>
  summary?: string
}

export interface AiChatResponse {
  replacement?: string
  thought?: string
  reply: string
  action: AiSlideAction
  targetSlideIndex?: number
  proposedSlide?: Record<string, unknown>
  proposals?: AiSlideProposal[]
  updatedSummary?: string
}

/** Phản hồi chat phải có action, và có slide đề xuất hoặc câu trả lời. */
const requireChatResponse = (text: string) => {
  const parsed = safeParseAiJson<Record<string, unknown>>(text)
  const isSlide = (value: unknown) =>
    Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  const hasProposal =
    isSlide(parsed?.proposedSlide) ||
    (Array.isArray(parsed?.proposals) &&
      parsed.proposals.some((p) => isSlide(p?.proposedSlide)))
  if (
    typeof parsed?.action !== 'string' ||
    !(hasProposal || String(parsed.reply ?? '').trim())
  )
    throw new InvalidAiOutputError()
}

/**
 * Trò chuyện AI và đề xuất chỉnh sửa/tạo slide dựa trên toàn bộ ngữ cảnh bài giảng.
 */
export const chatAndProposeSlideEdit = async (
  userMessage: string,
  context: AiChatContext,
  signal?: AbortSignal
): Promise<AiChatResponse> => {
  const normalizedMessage = userMessage.trim()
  const ai = getAiClient()

  try {
    const systemInstruction =
      'Bạn là một chuyên gia sư phạm, giám đốc sáng tạo và trợ lý thiết kế bài giảng trình chiếu chuyên nghiệp hàng đầu. ' +
      'Nhiệm vụ của bạn là đồng hành cùng người dùng trong giao diện Slide Editor như một Agent thông minh: hỗ trợ trao đổi, tư vấn, và thực hiện chỉnh sửa / bổ sung / tái cấu trúc bài giảng. ' +
      'Bạn có đầy đủ nhận thức ngữ cảnh (Context Awareness) bao gồm:\n' +
      '- Toàn bộ danh mục các slide trong bài giảng (slidesCatalog: gồm số thứ tự slideNumber, id, title, bullets, layout).\n' +
      '- Slide hiện tại mà người dùng đang mở (currentSlide với đầy đủ components).\n' +
      '- Tóm tắt cốt lõi bài giảng (contextSummary) duy trì tính nhất quán xuyên suốt.\n' +
      '- Slide trước/sau (surroundingSlides), thành phần đang chọn (selectedElement), tài liệu tham khảo (sourceMaterial) và lịch sử trò chuyện.\n\n' +
      'Nếu dữ liệu có mâu thuẫn, nội dung đang hiển thị trong components của currentSlide là nguồn hiện hành và BẮT BUỘC được ưu tiên hơn contentItems, contextSummary hoặc lịch sử cũ.\n\n' +
      'QUY TẮC NHẬN DIỆN PHẠM VI & MỤC TIÊU (SCOPE & TARGET RESOLUTION - BẮT BUỘC TUÂN THỦ):\n' +
      'Trước khi quyết định hành động, bạn BẮT BUỘC phải phân tích ý định của người dùng thuộc 1 trong 3 trường hợp sau:\n\n' +
      '1. PHẠM VI TOÀN BÀI HOẶC HÀNG LOẠT (Global / Multi-slide Scope):\n' +
      '   - Dấu hiệu nhận biết: Câu yêu cầu nhắc đến "các slide...", "toàn bộ slide", "sau các khái niệm", "mỗi phần", "tất cả", "toàn bài", "thêm ví dụ code sau định nghĩa", "đọc lại toàn bộ", hoặc tác động lên nhiều chủ đề trong bài giảng.\n' +
      '   - BẮT BUỘC phân biệt rõ 2 loại yêu cầu hàng loạt:\n' +
      '     + LOẠI 1 - CHỈNH SỬA / CẬP NHẬT HÀNG LOẠT SLIDE HIỆN CÓ (Batch Update):\n' +
      '       Khi người dùng yêu cầu: "Đọc lại toàn bộ slide, chỉnh sửa layout sao cho không bị đè chữ", "chỉnh sửa các slide", "rút gọn nội dung tất cả các slide", "đổi bố cục các slide"...\n' +
      '       -> BẮT BUỘC trả về "action": "BATCH_CHANGES".\n' +
      '       -> Mảng "proposals" chứa các đề xuất với "action": "UPDATE_SLIDE" cho từng slide tương ứng trong "slidesCatalog".\n' +
      '       -> "targetSlideIndex": là 0-indexed vị trí của chính slide cần cập nhật (Slide 1: index 0, Slide 2: index 1,...).\n' +
      '       -> TUYỆT ĐỐI KHÔNG DÙNG "CREATE_SLIDE" trong trường hợp này, vì nếu dùng CREATE_SLIDE sẽ nhân đôi slide và giữ nguyên các slide cũ bị lỗi!\n' +
      '     + LOẠI 2 - THÊM / TẠO MỚI HÀNG LOẠT SLIDE MỚI (Batch Create):\n' +
      '       Khi người dùng yêu cầu: "thêm/viết các slide ví dụ code sau các slide khái niệm", "tạo slide bài tập cho mỗi chương"...\n' +
      '       -> BẮT BUỘC trả về "action": "BATCH_CHANGES".\n' +
      '       -> Mảng "proposals" chứa các slide mới với "action": "CREATE_SLIDE" (từ 3 đến 6 slides).\n' +
      '       -> "targetSlideIndex": là vị trí của slide đứng trước vị trí cần chèn.\n\n' +
      '2. PHẠM VI CHỈ ĐỊNH RÕ RÀNG SLIDE ĐÍCH (Explicit Slide / Topic Target Scope):\n' +
      '   - Dấu hiệu nhận biết: Người dùng nhắc đến số thứ tự slide (ví dụ: "sửa slide 3", "thêm slide sau slide 5", "tạo slide sau slide 2") HOẶC nhắc đến tiêu đề/chủ đề cụ thể (ví dụ: "sửa slide về Ngăn xếp", "thêm ví dụ vào phần Biến và Kiểu dữ liệu", "viết lại phần Con trỏ").\n' +
      '   - Hành vi BẮT BUỘC: Tra cứu trong "slidesCatalog" để tìm slide có tiêu đề hoặc số thứ tự khớp nhất. Đặt "targetSlideIndex" là vị trí của slide tìm được đó trong bài giảng. TUYỆT ĐỐI KHÔNG mặc định lấy slide hiện tại (currentSlide) nếu slide người dùng nói đến khác với slide hiện tại!\n\n' +
      '3. PHẠM VI CỤC BỘ TẠI SLIDE ĐANG MỞ (Current Slide Scope):\n' +
      '   - Dấu hiệu nhận biết: Người dùng dùng từ ngữ chỉ vị trí hiện tại ("slide này", "ở đây", "tiêu đề này", "khối chữ này") HOẶC các câu lệnh chỉnh sửa chung chung ("rút ngắn lại", "viết chi tiết hơn", "đổi sang layout 3 cột", "đổi màu") mà không nhắc tới bất kỳ slide hay chủ đề nào khác.\n' +
      '   - Hành vi BẮT BUỘC: Lúc này mới áp dụng chỉnh sửa vào slide hiện tại ("targetSlideIndex": currentSlideIndex) và sử dụng các component của currentSlide để tinh chỉnh.\n\n' +
      'QUY TẮC BẮT BUỘC KHI XÁC ĐỊNH HÀNH ĐỘNG (ACTION) & ĐỀ XUẤT:\n' +
      '1. "BATCH_CHANGES" (ÁP DỤNG HÀNG LOẠT):\n' +
      '   - Phục vụ cả 2 mục đích: Cập nhật nhiều slide đã có ("action": "UPDATE_SLIDE" cho từng phần tử) HOẶC tạo thêm nhiều slide mới ("action": "CREATE_SLIDE" cho từng phần tử).\n' +
      '   - TUYỆT ĐỐI KHÔNG xuất trường "proposedSlide" ở ngoài cùng JSON khi action là "BATCH_CHANGES". Toàn bộ các slide BẮT BUỘC phải nằm trong mảng "proposals".\n' +
      '   - BẮT BUỘC sắp xếp các phần tử trong "proposals" theo thứ tự targetSlideIndex tăng dần.\n\n' +
      '2. "CREATE_SLIDE" (ĐÚNG 1 SLIDE MỚI ĐƠN LẺ):\n' +
      '   - Chỉ dùng khi người dùng yêu cầu thêm đúng 1 slide duy nhất (ví dụ: "thêm 1 slide kết luận ở cuối").\n' +
      '   - "targetSlideIndex": vị trí slide đứng trước vị trí cần chèn.\n' +
      '   - "proposedSlide": đối tượng slide mới hoàn chỉnh.\n\n' +
      '3. "UPDATE_SLIDE" (CẬP NHẬT 1 SLIDE HIỆN CÓ):\n' +
      '   - Chỉ dùng khi người dùng yêu cầu chỉnh sửa, tóm gọn, viết lại, hoặc thay đổi nội dung của một slide đã có sẵn.\n' +
      '   - TUYỆT ĐỐI KHÔNG dùng khi người dùng yêu cầu thêm slide mới hoặc viết slide sau slide khác!\n' +
      '   - "targetSlideIndex": 0-indexed vị trí slide cần cập nhật.\n' +
      '   - "proposedSlide": đối tượng slide với nội dung sau khi cập nhật.\n' +
      '   - Khi người dùng yêu cầu đổi màu, đặt mã HEX vào các trường của "proposedSlide": "backgroundColor" (màu nền), "accentColor" (màu nhấn), "textColor" (màu chữ tiêu đề). Chỉ đặt trường được yêu cầu.\n\n' +
      '4. "CHAT_ONLY":\n' +
      '   - Khi người dùng chỉ hỏi đáp, xin tư vấn mà không yêu cầu thay đổi hay tạo slide.\n\n' +
      'CẤU TRÚC JSON PHẢN HỒI MẪU CHO BATCH_CHANGES (Khi yêu cầu thêm slide ví dụ code sau các khái niệm/lý thuyết):\n' +
      '{\n' +
      '  "reply": "Tôi đã tạo 4 slide ví dụ code minh họa bằng C++ chèn ngay sau các phần lý thuyết trọng tâm của bài giảng.",\n' +
      '  "action": "BATCH_CHANGES",\n' +
      '  "proposals": [\n' +
      '    {\n' +
      '      "action": "CREATE_SLIDE",\n' +
      '      "targetSlideIndex": 1,\n' +
      '      "summary": "Ví dụ Code: Cấu Trúc Node",\n' +
      '      "proposedSlide": {\n' +
      '        "header": "VÍ DỤ CODE C++",\n' +
      '        "title": "Cài Đặt Node và Chèn Đầu Danh Sách",\n' +
      '        "subtitle": "Thao tác con trỏ và cấp phát động trong C++",\n' +
      '        "layout": "code",\n' +
      '        "codeLanguage": "cpp",\n' +
      '        "codeSnippet": "#include <iostream>\\nusing namespace std;\\n\\nstruct Node {\\n    int data;\\n    Node* next;\\n};\\n\\nvoid pushHead(Node*& head, int val) {\\n    Node* newNode = new Node{val, head};\\n    head = newNode;\\n    cout << \\"Đã thêm: \\" << val << endl;\\n}",\n' +
      '        "contentItems": [\n' +
      '          { "title": "Cấu trúc Node", "description": "Lưu dữ liệu và con trỏ next tới phần tử kế." },\n' +
      '          { "title": "Cấp phát động", "description": "Dùng toán tử new để tạo node trên vùng nhớ Heap." },\n' +
      '          { "title": "Độ phức tạp O(1)", "description": "Gắn node mới lên đầu giúp tối ưu thời gian O(1)." }\n' +
      '        ],\n' +
      '        "bullets": ["Quản lý chặt chẽ con trỏ head", "Giải phóng bộ nhớ bằng delete khi xóa"],\n' +
      '        "speakerNotes": "Giải thích chi tiết cơ chế cấp phát bộ nhớ động của Node trong danh sách liên kết đơn."\n' +
      '      }\n' +
      '    },\n' +
      '    {\n' +
      '      "action": "CREATE_SLIDE",\n' +
      '      "targetSlideIndex": 2,\n' +
      '      "summary": "Ví dụ Code: Thao Tác Ngăn Xếp",\n' +
      '      "proposedSlide": {\n' +
      '        "header": "VÍ DỤ CODE C++",\n' +
      '        "title": "Thực Thi Ngăn Xếp (Stack) Với Mảng",\n' +
      '        "subtitle": "Nguyên lý LIFO: Thao tác Push và Pop",\n' +
      '        "layout": "code",\n' +
      '        "codeLanguage": "cpp",\n' +
      '        "codeSnippet": "#include <iostream>\\n#define MAX 100\\nusing namespace std;\\n\\nint top = -1;\\nint stackArr[MAX];\\n\\nvoid push(int val) {\\n    if (top >= MAX - 1) return;\\n    stackArr[++top] = val;\\n}\\n\\nint pop() {\\n    if (top < 0) return -1;\\n    return stackArr[top--];\\n}",\n' +
      '        "contentItems": [\n' +
      '          { "title": "Chỉ số top", "description": "Theo dõi vị trí phần tử trên cùng của Stack." },\n' +
      '          { "title": "Thao tác Push/Pop", "description": "Thêm và lấy phần tử với độ phức tạp tối ưu O(1)." },\n' +
      '          { "title": "Tràn ngăn xếp", "description": "Kiểm tra giới hạn MAX để tránh tràn bộ đệm." }\n' +
      '        ],\n' +
      '        "bullets": ["Quy tắc vào sau ra trước (LIFO)", "Cần kiểm tra mảng rỗng trước khi pop"],\n' +
      '        "speakerNotes": "Lưu ý học viên về kích thước bộ nhớ và xử lý lỗi tràn ngăn xếp (Stack Overflow)."\n' +
      '      }\n' +
      '    },\n' +
      '    {\n' +
      '      "action": "CREATE_SLIDE",\n' +
      '      "targetSlideIndex": 3,\n' +
      '      "summary": "Ví dụ Code: Tìm Kiếm Nhị Phân",\n' +
      '      "proposedSlide": {\n' +
      '        "header": "VÍ DỤ CODE C++",\n' +
      '        "title": "Thuật Toán Tìm Kiếm Nhị Phân",\n' +
      '        "subtitle": "Tối ưu hóa tìm kiếm trên mảng đã sắp xếp",\n' +
      '        "layout": "code",\n' +
      '        "codeLanguage": "cpp",\n' +
      '        "codeSnippet": "int binarySearch(int arr[], int n, int x) {\\n    int left = 0, right = n - 1;\\n    while (left <= right) {\\n        int mid = left + (right - left) / 2;\\n        if (arr[mid] == x) return mid;\\n        if (arr[mid] < x) left = mid + 1;\\n        else right = mid - 1;\\n    }\\n    return -1;\\n}",\n' +
      '        "contentItems": [\n' +
      '          { "title": "Phân đôi không gian", "description": "Giảm một nửa số phần tử cần xét sau mỗi bước." },\n' +
      '          { "title": "Độ phức tạp O(log n)", "description": "Vượt trội hoàn toàn so với tìm kiếm tuần tự O(n)." },\n' +
      '          { "title": "Tránh tràn số", "description": "Tính mid = left + (right - left) / 2 an toàn tuyệt đối." }\n' +
      '        ],\n' +
      '        "bullets": ["Điều kiện tiên quyết: Mảng phải được sắp xếp trước", "Thời gian thực thi O(log n)"],\n' +
      '        "speakerNotes": "Nhắc nhở học viên về lỗi tràn số nguyên khi tính (left + right) / 2."\n' +
      '      }\n' +
      '    },\n' +
      '    {\n' +
      '      "action": "CREATE_SLIDE",\n' +
      '      "targetSlideIndex": 4,\n' +
      '      "summary": "Ví dụ Code: Thuật Toán Sắp Xếp Nổi Bọt",\n' +
      '      "proposedSlide": {\n' +
      '        "header": "VÍ DỤ CODE C++",\n' +
      '        "title": "Cài Đặt Bubble Sort Trong C++",\n' +
      '        "subtitle": "Đổi chỗ các cặp phần tử liền kề sai thứ tự",\n' +
      '        "layout": "code",\n' +
      '        "codeLanguage": "cpp",\n' +
      '        "codeSnippet": "void bubbleSort(int arr[], int n) {\\n    for (int i = 0; i < n - 1; i++) {\\n        bool swapped = false;\\n        for (int j = 0; j < n - i - 1; j++) {\\n            if (arr[j] > arr[j + 1]) {\\n                swap(arr[j], arr[j + 1]);\\n                swapped = true;\\n            }\\n        }\\n        if (!swapped) break;\\n    }\\n}",\n' +
      '        "contentItems": [\n' +
      '          { "title": "Vòng lặp kép", "description": "Duyệt qua mảng và đẩy phần tử lớn nhất về cuối." },\n' +
      '          { "title": "Tối ưu cờ swapped", "description": "Dừng sớm khi mảng đã có thứ tự, tối ưu trường hợp tốt nhất O(n)." },\n' +
      '          { "title": "Độ phức tạp O(n^2)", "description": "Dễ hiểu, phù hợp cho tập dữ liệu kích thước nhỏ." }\n' +
      '        ],\n' +
      '        "bullets": ["Cơ chế nổi bọt phần tử", "Tối ưu hóa dừng sớm với biến swapped"],\n' +
      '        "speakerNotes": "Phân tích số phép so sánh và hoán đổi vị trí của Bubble Sort."\n' +
      '      }\n' +
      '    }\n' +
      '  ],\n' +
      '  "updatedSummary": "Đã cập nhật bài giảng C++ với 4 slide ví dụ code thực hành sau các bài lý thuyết."\n' +
      '}\n\n' +
      'QUY TẮC BỐ CỤC (LAYOUTS) & CHỐNG TRÀN CHỮ, ĐÈ CHỮ (BẮT BUỘC TUÂN THỦ):\n' +
      '1. Layout "metrics-grid" (Lưới chỉ số thống kê nổi bật):\n' +
      '   - Dùng cho 2-3 số liệu thống kê lớn (Big Numbers), tỷ lệ, Big-O, kết quả đo lường.\n' +
      '   - Mỗi item trong "contentItems" có: "stat", "title", "description".\n' +
      '   - "stat": BẮT BUỘC LÀ SỐ LIỆU SIÊU NGẮN (tối đa 4-6 ký tự, ví dụ: "500+", "95%", "10x", "Top 1", "O(1)", "$2M").\n' +
      '   - TUYỆT ĐỐI KHÔNG để câu văn hoặc cụm từ dài (như "Ứng dụng Rộng rãi", "Nghiên cứu khoa học") vào trường "stat". Nếu nội dung mang tính định tính/mô tả khái niệm, BẮT BUỘC chuyển layout sang "cards" hoặc chuyển "stat" thành số liệu ngắn gọn (ví dụ: "100%", "Top 1")!\n' +
      '   - KHI NGƯỜI DÙNG PHÀN NÀN "TRÀN CHỮ / ĐÈ CHỮ / CHỮ CHỒNG LÊN NHAU" Ở SLIDE DÙNG "metrics-grid":\n' +
      '     + Kiểm tra ngay slide đích: Nếu có "stat" là văn bản dài, BẮT BUỘC rút gọn "stat" thành con số (<= 5 ký tự) HOẶC đổi "layout": "cards"!\n' +
      '     + Rút gọn "description" còn 12-16 từ súc tích.\n' +
      '2. Layout "cards" (Lưới thẻ thông dụng): Bố cục an toàn nhất cho mọi nội dung lý thuyết, định nghĩa, đặc điểm. Thẻ tự động co giãn, không bao giờ đè chữ.\n' +
      '3. Layout "split-highlight": 1 Thẻ Hero lớn bên trái + 2 Thẻ con bên phải. Dùng khi có 1 ý quan trọng hàng đầu.\n' +
      'BẢNG MẪU NHẬN DIỆN KHẨU NGỮ TIẾNG VIỆT & HÀNH ĐỘNG CHUẨN (FEW-SHOT EXAMPLES):\n' +
      '1. Khẩu ngữ: "Phần [Tên cụm từ] cơ mà" / "Chỗ này bị lỗi cơ mà" / "Sửa phần [Tên] cơ mà":\n' +
      '   - Ý định thực sự: Người dùng đang nhấn mạnh vào thành phần [Tên] vì thành phần đó đang bị lỗi hiển thị, tràn chữ hoặc đè chữ, KHÔNG PHẢI người dùng yêu cầu viết văn dài dòng về chủ đề đó!\n' +
      '   - Hành động chuẩn: Kiểm tra xem cụm từ đó đang nằm ở đâu. Nếu nằm ở ô "stat" của layout "metrics-grid", BẮT BUỘC đổi layout sang "cards" hoặc rút gọn thành số ngắn (<= 5 ký tự). Trong "reply", giải thích rõ: "Tôi nhận thấy cụm từ [...] đang gây tràn/đè chữ ở ô số liệu nên tôi đã chuyển layout sang thẻ Cards để hiển thị thông thoáng và hoàn toàn hết đè chữ."\n' +
      '2. Khẩu ngữ: "Bị đè chữ rồi" / "Chữ chồng lên nhau" / "Vỡ khung rồi":\n' +
      '   - Ý định thực sự: Khắc phục lỗi bố cục vật lý.\n' +
      '   - Hành động chuẩn: Chuyển sang layout "cards", rút gọn "description" còn 12-14 từ.\n' +
      '3. Khẩu ngữ: "Rút gọn lại" / "Dài quá":\n' +
      '   - Ý định thực sự: Rút gọn văn bản description còn 1-2 câu ngắn (10-14 từ).\n\n' +
      'QUY TẮC CƯỠNG CHẾ ĐẶC BIỆT KHI VIẾT SLIDE VÍ DỤ CODE:\n' +
      '- BẮT BUỘC đặt "layout": "code", "codeLanguage": "cpp".\n' +
      '- BẮT BUỘC cung cấp trường "codeSnippet" chứa mã nguồn C++ thực tế hoàn chỉnh, có khai báo struct/biến/hàm/cout. TUYỆT ĐỐI KHÔNG ĐƯỢC VIẾT VĂN XUÔI LÝ THUYẾT TRONG CODE!\n\n' +
      'QUY TẮC ĐỘ DÀI VĂN BẢN (CHỐNG TRÀN CHỮ - BẮT BUỘC):\n' +
      '- Tiêu đề chính của slide (title): Ngắn gọn từ 4 đến 8 từ. Tránh tiêu đề quá dài làm tràn 3-4 dòng.\n' +
      '- Tiêu đề con của mỗi khối (item title): Súc tích từ 3 đến 6 từ.\n' +
      '- Nội dung mô tả (description) của mỗi khối: BẮT BUỘC KHÔNG VƯỢT QUÁ 14 ĐẾN 18 TỪ (tối đa 1-2 câu súc tích). TUYỆT ĐỐI KHÔNG VIẾT ĐOẠN VĂN DÀI (trên 22 từ) vì sẽ làm vỡ khung thẻ và tràn ra ngoài đường viền slide!\n' +
      '- BẤT KỲ KHI NÀO người dùng yêu cầu "sửa slide", "đẹp và gọn gàng", "rút gọn", "sửa layout", "chống đè chữ": Bạn BẮT BUỘC phải biên tập lại toàn bộ các câu văn dài dòng thành các câu cô đọng, giàu giá trị thông tin, chỉ dài 12-16 từ mỗi thẻ!\n\n' +
      'QUY TẮC PHẢN HỒI JSON:\n' +
      '- Cung cấp trường "thought" (Chuỗi suy luận): Phân tích ngắn gọn ý định người dùng (Sửa nội dung hay Lỗi hiển thị đồ họa) và giải pháp bố cục được chọn trước khi xuất JSON.\n' +
      '- Phản hồi BẮT BUỘC là JSON thuần túy theo cấu trúc trên. Tuyệt đối không chèn ký tự xuống dòng thô bên trong chuỗi string.'

    const isExplicitChatOnly = isExplicitChatOnlyRequest(normalizedMessage)
    const isShortHintAddition =
      !isExplicitChatOnly && isShortHintAdditionRequest(normalizedMessage)
    const requestedHintLabel = isShortHintAddition
      ? extractRequestedHintLabel(normalizedMessage)
      : undefined
    const isUserAskingBatch =
      !isExplicitChatOnly &&
      !isShortHintAddition &&
      /\b(các slide|nhiều slide|mỗi slide|các khái niệm|mỗi phần|toàn bộ|tất cả|sau các|hàng loạt|toàn bài)\b/i.test(
        normalizedMessage
      )
    const canTargetCurrentSlide =
      !isExplicitChatOnly && !isShortHintAddition && !isUserAskingBatch
    const isStyleOnly =
      canTargetCurrentSlide && isStyleOnlyRequest(normalizedMessage)
    // "Thêm X vào slide hiện tại" là sửa slide đang mở, không phải tạo slide mới.
    const isCurrentSlideEdit =
      canTargetCurrentSlide &&
      targetsCurrentSlide(
        normalizedMessage,
        isStyleOnly || Boolean(context.selectedElement)
      )
    const isUserAskingToCreate =
      !isExplicitChatOnly &&
      !isShortHintAddition &&
      !isCurrentSlideEdit &&
      (/\b(thêm|tạo|bổ sung|viết thêm|chèn thêm)\b.*?\b(slide|slides|trang)\b/i.test(
        normalizedMessage
      ) ||
        /\b(thêm|tạo|bổ sung)\b.*?\b(ví dụ|code|bài tập|minh họa)\b.*?\b(sau|cho)\b/i.test(
          normalizedMessage
        ))

    const isUserAskingToEdit =
      !isExplicitChatOnly &&
      /\b(sửa|chỉnh sửa|điều chỉnh|đổi|thay đổi|cập nhật|rút gọn|viết lại|format|bố cục|layout|đè chữ|tràn chữ|chống đè|đọc lại|xem lại|khắc phục|sắp xếp)\b/i.test(
        normalizedMessage
      )

    const isAskingNewCodeExamples =
      isUserAskingToCreate &&
      /\b(code|ví dụ|c\+\+|thực hành|minh họa)\b/i.test(normalizedMessage)

    // Tự động phân tích các slide lý thuyết/khái niệm trong danh mục để ép targetSlideIndex chính xác
    let forcedTargetInstructions = ''
    if (
      isUserAskingBatch &&
      isUserAskingToEdit &&
      !isUserAskingToCreate &&
      context.slidesCatalog &&
      context.slidesCatalog.length > 0
    ) {
      forcedTargetInstructions =
        `\n⚠️ BẮT BUỘC CHỈNH SỬA TRỰC TIẾP TRÊN CÁC SLIDE HIỆN CÓ ("action": "UPDATE_SLIDE"):\n` +
        `Người dùng yêu cầu đọc lại toàn bộ bài giảng và chỉnh sửa layout/rút gọn văn bản để chống đè chữ.\n` +
        `BẮT BUỘC THỰC HIỆN ĐÚNG CÁC NGUYÊN TẮC SAU:\n` +
        `1. Chọn "action": "BATCH_CHANGES".\n` +
        `2. Mảng "proposals" BẮT BUỘC chứa các đề xuất cập nhật cho tất cả các slide trong bài giảng.\n` +
        `3. Mỗi phần tử trong "proposals" BẮT BUỘC DÙNG "action": "UPDATE_SLIDE". TUYỆT ĐỐI KHÔNG DÙNG "CREATE_SLIDE" vì người dùng không yêu cầu thêm slide mới, nếu dùng CREATE_SLIDE sẽ nhân đôi slide và giữ nguyên các slide cũ bị lỗi!\n` +
        `4. "targetSlideIndex": là 0-indexed vị trí của từng slide hiện có trong bài giảng (Slide 1: index 0, Slide 2: index 1, Slide 3: index 2,...).\n` +
        `5. "proposedSlide": đối tượng slide với tiêu đề và các "contentItems" được viết lại súc tích (12-18 từ mỗi mô tả), bố cục thông thoáng, tuyệt đối không bị đè chữ.\n`
    } else if (
      isUserAskingBatch &&
      isAskingNewCodeExamples &&
      context.slidesCatalog &&
      context.slidesCatalog.length > 1
    ) {
      const conceptRegex =
        /khái niệm|định nghĩa|cấu trúc|thuật toán|tổng quan|nguyên lý|ngăn xếp|hàng đợi|danh sách|cây|đồ thị|con trỏ|mảng|đệ quy|sắp xếp|tìm kiếm|biến|kiểu|vòng lặp|hàm|lớp|struct|class/i

      let targetedSlides = context.slidesCatalog.filter((s) =>
        conceptRegex.test(s.title)
      )

      if (targetedSlides.length < 2) {
        // Nếu không khớp từ khóa thì lấy các slide ở giữa bài giảng (bỏ slide 1 mở đầu)
        targetedSlides = context.slidesCatalog.filter(
          (_s, idx) => idx > 0 && idx < context.slidesCatalog!.length - 1
        )
      }

      // Giới hạn từ 3 đến 5 slide tiêu biểu
      const selectedForcedSlides = targetedSlides.slice(0, 5)

      if (selectedForcedSlides.length > 0) {
        forcedTargetInstructions =
          `\n⚠️ BẮT BUỘC TẠO SLIDE VÍ DỤ CODE C++ MỚI SAU CÁC KHÁI NIỆM:\n` +
          `Người dùng yêu cầu bổ sung các slide ví dụ sau các khái niệm/nội dung đã nêu trong bài giảng.\n` +
          `Dựa trên danh mục bài giảng, bạn BẮT BUỘC PHẢI TẠO ĐÚNG ${selectedForcedSlides.length} SLIDE VÍ DỤ CODE C++ MỚI ("action": "CREATE_SLIDE"), chèn ngay sau các slide sau:\n` +
          selectedForcedSlides
            .map(
              (s) =>
                `  + Slide ${s.slideNumber}: "${s.title}" -> BẮT BUỘC tạo 1 slide ví dụ code C++ chèn sau slide này (targetSlideIndex: ${s.slideNumber - 1})`
            )
            .join('\n') +
          `\nTUYỆT ĐỐI KHÔNG ĐƯỢC THIẾU HOẶC CHỈ TRẢ VỀ 1 SLIDE! Mảng "proposals" BẮT BUỘC PHẢI CHỨA ĐỦ ${selectedForcedSlides.length} PHẦN TỬ tương ứng với các targetSlideIndex trên.\n`
      }
    }

    const catalogFormatted = (context.slidesCatalog || [])
      .map((s) => {
        let lines = `  - Slide ${s.slideNumber} (index: ${s.slideNumber - 1}): "${s.title}" [layout: ${s.layout}]`
        if (s.header) lines += ` [header: "${s.header}"]`
        if (s.visibleText && s.visibleText.length > 0) {
          lines += `\n    Nội dung đang hiển thị: ${s.visibleText.join('; ')}`
        } else if (s.contentItems && s.contentItems.length > 0) {
          const itemsStr = s.contentItems
            .map((it, idx) => {
              let str = `      + Mục ${idx + 1}: `
              if (it.stat) str += `[Chỉ số/Stat: "${it.stat}"] `
              if (it.tag) str += `[Tag: "${it.tag}"] `
              str += `"${it.title}": "${it.description}"`
              return str
            })
            .join('\n')
          lines += `\n    Nội dung hiện tại:\n${itemsStr}`
        } else if (s.bullets && s.bullets.length > 0) {
          lines += `\n    Ý chính: ${s.bullets.slice(0, 3).join('; ')}`
        }
        return lines
      })
      .join('\n')

    let currentSlideInfo = 'Không có slide nào đang mở'
    if (context.currentSlide) {
      const cs = context.currentSlide
      const readableSlide = getAiReadableSlideContext(cs)
      const visibleTextSummary = readableSlide.visibleText
        .map((text, index) => `    ${index + 1}. "${text}"`)
        .join('\n')

      currentSlideInfo =
        `  - Đang mở: Slide ${(context.currentSlideIndex ?? 0) + 1}/${context.totalSlides}\n` +
        `  - Header: "${readableSlide.header}"\n` +
        `  - Tiêu đề: "${readableSlide.title || 'Không có tiêu đề'}"\n` +
        `  - Bố cục hiện tại: "${cs.layout || cs.contentLayout || 'cards'}"\n` +
        (visibleTextSummary
          ? `  - Nội dung đang hiển thị trên canvas (nguồn hiện hành):\n${visibleTextSummary}\n`
          : '') +
        (readableSlide.bullets.length > 0
          ? `  - Các ý chính: ${readableSlide.bullets.join('; ')}\n`
          : '')
    }

    const conversationHistoryText = (context.history || [])
      .slice(-8)
      .map((h) => `${h.role === 'user' ? 'Người dùng' : 'AI'}: ${h.text}`)
      .join('\n')

    const executionDirectives: string[] = []
    if (
      typeof context.creditBalance === 'number' &&
      typeof context.pricePerSlide === 'number' &&
      typeof context.maxCreatableSlides === 'number'
    ) {
      executionDirectives.push(
        `GIỚI HẠN AI CREDIT: Người dùng hiện còn ${context.creditBalance} credit; mỗi slide mới tốn ${context.pricePerSlide} credit; vì vậy chỉ được tạo tối đa ${context.maxCreatableSlides} slide mới trong phản hồi này.`,
        `Nếu người dùng yêu cầu nhiều hơn ${context.maxCreatableSlides} slide mới, chỉ trả về tối đa ${context.maxCreatableSlides} proposal có action "CREATE_SLIDE" và nói rõ đã giới hạn theo số credit còn lại. Tuyệt đối không vượt quá giới hạn này.`
      )
    }
    if (isExplicitChatOnly) {
      executionDirectives.push(
        'Đây là yêu cầu CHỈ HỎI ĐÁP. BẮT BUỘC chọn "action": "CHAT_ONLY".',
        'Chỉ trả lời câu hỏi dựa trên snapshot canvas hiện hành được cung cấp; không tạo proposedSlide và không tạo proposals.',
        'Không chỉnh sửa, tạo mới hoặc đề xuất áp dụng thay đổi lên bất kỳ slide nào.'
      )
    } else if (isShortHintAddition) {
      const requiredHintFormat = requestedHintLabel
        ? `"${requestedHintLabel}: Gợi ý: ..."`
        : '"Gợi ý: ..."'
      executionDirectives.push(
        'Đây là yêu cầu BỔ SUNG TỐI THIỂU trên slide hiện tại, BẮT BUỘC chọn "action": "UPDATE_SLIDE".',
        'Giữ nguyên tuyệt đối đề bài, dữ kiện, nhiệm vụ học sinh, tiêu đề, bố cục, contentItems, bullets và các nội dung đã có.',
        'Chỉ bổ sung đúng MỘT câu gợi ý ngắn, tối đa 18 từ. Không viết lại, tóm tắt hoặc thay thế bất kỳ nội dung cũ nào.',
        `Trong proposedSlide, sao chép nguyên slide hiện tại và nối câu mới theo đúng dạng ${requiredHintFormat} vào trường subtitle.`,
        ...(requestedHintLabel
          ? [
              `BẮT BUỘC giữ nguyên nhãn "${requestedHintLabel}" và đặt nhãn này ngay trước nội dung gợi ý.`
            ]
          : [])
      )
    } else if (
      isUserAskingBatch &&
      isUserAskingToEdit &&
      !isUserAskingToCreate
    ) {
      executionDirectives.push(
        'Người dùng yêu cầu chỉnh sửa/chống đè chữ toàn bộ bài giảng: BẮT BUỘC chọn "action": "BATCH_CHANGES" với các phần tử trong "proposals" có "action": "UPDATE_SLIDE".',
        'Duyệt qua từng slide trong slidesCatalog, đặt "targetSlideIndex" là vị trí 0-indexed tương ứng (0, 1, 2, ...).',
        'TUYỆT ĐỐI KHÔNG DÙNG "CREATE_SLIDE" vì người dùng không yêu cầu thêm slide, dùng CREATE_SLIDE sẽ nhân bản bài giảng và làm hỏng bài của người dùng!',
        'Viết lại nội dung description của từng item thật súc tích (12-18 từ), chọn bố cục layout thích hợp để không bao giờ bị đè chữ hay tràn chữ.',
        'TUYỆT ĐỐI KHÔNG xuất trường proposedSlide ở ngoài cùng JSON khi là BATCH_CHANGES. Toàn bộ các slide phải nằm trong mảng proposals.'
      )
    } else if (isAskingNewCodeExamples) {
      executionDirectives.push(
        'Khi người dùng yêu cầu tạo/thêm các slide sau các khái niệm/lý thuyết: BẮT BUỘC chọn "action": "BATCH_CHANGES".',
        'MẢNG "proposals" BẮT BUỘC PHẢI CHỨA TỐI THIỂU TỪ 3 ĐẾN 6 SLIDE ĐỀ XUẤT ("action": "CREATE_SLIDE"), TUYỆT ĐỐI KHÔNG ĐƯỢC CHỈ TẠO 1 SLIDE.',
        'Duyệt danh mục slidesCatalog và chèn slide ví dụ mới sau các slide lý thuyết tiêu biểu (ví dụ: sau slide 2, 3, 4, 5, 6...).',
        'TUYỆT ĐỐI KHÔNG xuất trường proposedSlide ở ngoài cùng JSON khi là BATCH_CHANGES. Toàn bộ slide mới phải nằm trong mảng proposals.',
        'SLIDE VÍ DỤ CODE PHẢI CÓ CODE C++ THỰC TẾ TRONG "codeSnippet" VỚI LAYOUT "code", TUYỆT ĐỐI KHÔNG VIẾT VĂN XUÔI LÝ THUYẾT!'
      )
    } else if (isUserAskingToCreate) {
      executionDirectives.push(
        'Người dùng yêu cầu tạo slide mới: Chọn "action": "CREATE_SLIDE" (hoặc "BATCH_CHANGES" nếu tạo nhiều slide).',
        '"targetSlideIndex": Vị trí slide đứng trước vị trí cần chèn.',
        'Sinh nội dung slide mới hoàn chỉnh theo bố cục phù hợp.'
      )
    } else {
      const slideNumMatch = normalizedMessage.match(/\bslide\s*(\d+)\b/i)
      const targetIndexHint = slideNumMatch
        ? parseInt(slideNumMatch[1], 10) - 1
        : (context.currentSlideIndex ?? 0)

      executionDirectives.push(
        'Người dùng yêu cầu chỉnh sửa slide: Chọn "action": "UPDATE_SLIDE".',
        `"targetSlideIndex": Vị trí 0-indexed của slide cần chỉnh sửa (người dùng nhắc đích danh: ${slideNumMatch ? `Slide ${slideNumMatch[1]} -> index ${targetIndexHint}` : `Slide hiện tại -> index ${targetIndexHint}`}).`
      )
      if (isCurrentSlideEdit) {
        executionDirectives.push(
          `Yêu cầu này áp dụng cho SLIDE ĐANG MỞ: BẮT BUỘC "action": "UPDATE_SLIDE" với "targetSlideIndex": ${context.currentSlideIndex}. TUYỆT ĐỐI KHÔNG tạo slide mới; "thêm" ở đây là thêm nội dung vào chính slide này.`,
          'Giữ nguyên tiêu đề, bố cục, contentItems, bullets và mọi câu chữ đã có; chỉ bổ sung hoặc sửa đúng phần người dùng yêu cầu.'
        )
      } else {
        executionDirectives.push(
          'Nếu slide bị tràn chữ hoặc đè chữ: Kiểm tra layout của slide đó. Nếu là "metrics-grid" mà có "stat" là câu chữ dài (như "Ứng dụng Rộng rãi"), BẮT BUỘC rút ngắn "stat" thành số liệu ngắn gọn (<= 5 ký tự như "100%", "Top 1", "500+") HOẶC chuyển "layout": "cards", đồng thời rút gọn "description" còn 12-16 từ súc tích.',
          'Trả về đối tượng proposedSlide hoàn chỉnh với nội dung mới đã khắc phục triệt để lỗi đè chữ.'
        )
      }
      if (isStyleOnly) {
        executionDirectives.push(
          'Đây là yêu cầu CHỈ ĐỔI MÀU: proposedSlide chỉ cần chứa các trường màu được yêu cầu ("backgroundColor", "textColor", "accentColor", mã HEX). Không viết lại nội dung chữ, không đổi layout.'
        )
      }
    }

    const userPromptContent =
      `# THÔNG TIN BÀI GIẢNG: "${context.presentationTitle}" (Tổng: ${context.totalSlides} slides)\n\n` +
      `## 1. DANH MỤC TOÀN BỘ CÁC SLIDE (slidesCatalog):\n` +
      `*(BẮT BUỘC tra cứu danh mục này khi người dùng nói về slide khác, chủ đề cụ thể, hoặc khi yêu cầu thao tác trên nhiều slide/toàn bài)*\n` +
      `${catalogFormatted || '(Trống)'}\n\n` +
      `## 2. SLIDE NGƯỜI DÙNG ĐANG MỞ TRÊN MÀN HÌNH (Vị trí hiện tại: Slide ${(context.currentSlideIndex ?? 0) + 1}):\n` +
      `*(CHỈ sử dụng mục này khi người dùng yêu cầu sửa slide hiện tại hoặc không chỉ định slide/chủ đề nào khác)*\n` +
      `${currentSlideInfo}\n\n` +
      (context.outlineOverview
        ? `## 3. DÀN Ý CHUNG:\n${context.outlineOverview}\n\n`
        : '') +
      `## 4. TÓM TẮT CỐT LÕI BÀI GIẢNG:\n${context.contextSummary || 'Chưa có'}\n\n` +
      (conversationHistoryText
        ? `## 5. LỊCH SỬ HỘI THOẠI GẦN ĐÂY:\n${conversationHistoryText}\n\n`
        : '') +
      (context.sourceMaterial?.trim()
        ? `## 6. TÀI LIỆU NGUỒN (dữ liệu tham khảo):\n${context.sourceMaterial}\n\n`
        : '') +
      `# YÊU CẦU MỚI TỪ NGƯỜI DÙNG:\n"${normalizedMessage}"\n\n` +
      'CHỈ THỊ THỰC HIỆN BẮT BUỘC:\n' +
      executionDirectives.map((d, i) => `${i + 1}. ${d}`).join('\n') +
      (forcedTargetInstructions || '') +
      `\n${executionDirectives.length + 1}. Trả về đúng 1 JSON object hợp lệ.`

    const rawText = await generateTextWithRetry(
      ai,
      {
        model: DEFAULT_AI_MODEL,
        contents: userPromptContent,
        config: {
          abortSignal: signal,
          systemInstruction,
          temperature: 0.5,
          maxOutputTokens: 8192,
          responseMimeType: 'application/json'
        }
      },
      'ai.chatAndProposeSlideEdit',
      undefined,
      requireChatResponse
    )

    const parsed = safeParseAiJson<{
      thought?: string
      reply?: string
      action?: AiSlideAction
      targetSlideIndex?: number
      proposedSlide?: Record<string, unknown>
      proposals?: Array<{
        action?: 'CREATE_SLIDE' | 'UPDATE_SLIDE'
        targetSlideIndex?: number
        proposedSlide?: Record<string, unknown>
        summary?: string
      }>
      updatedSummary?: string
    }>(rawText)

    const reply = parsed.reply?.trim() || 'Tôi đã hoàn thành yêu cầu của bạn.'
    let action: AiSlideAction = parsed.action || 'CHAT_ONLY'
    if (
      action !== 'UPDATE_CURRENT_SLIDE' &&
      action !== 'UPDATE_SLIDE' &&
      action !== 'CREATE_SLIDE' &&
      action !== 'BATCH_CHANGES' &&
      action !== 'CHAT_ONLY'
    ) {
      action = 'CHAT_ONLY'
    }
    if (isExplicitChatOnly) action = 'CHAT_ONLY'

    let rawProposals =
      !isExplicitChatOnly && Array.isArray(parsed.proposals)
        ? parsed.proposals
        : []
    if (isShortHintAddition && parsed.proposedSlide) {
      action = 'UPDATE_SLIDE'
    }

    // Chuẩn hóa nếu AI trả về proposedSlide đơn lẻ nhưng không có proposals
    if (rawProposals.length === 0 && parsed.proposedSlide) {
      if (
        action === 'CREATE_SLIDE' ||
        action === 'UPDATE_SLIDE' ||
        action === 'UPDATE_CURRENT_SLIDE'
      ) {
        rawProposals = [
          {
            action: action === 'CREATE_SLIDE' ? 'CREATE_SLIDE' : 'UPDATE_SLIDE',
            targetSlideIndex:
              parsed.targetSlideIndex ?? context.currentSlideIndex,
            proposedSlide: parsed.proposedSlide,
            summary: reply
          }
        ]
      }
    }

    if (isShortHintAddition && rawProposals.length > 0) {
      const currentSlideProposal =
        rawProposals.find(
          (proposal) => proposal.targetSlideIndex === context.currentSlideIndex
        ) || rawProposals[0]
      action = 'UPDATE_SLIDE'
      rawProposals = [
        {
          ...currentSlideProposal,
          action: 'UPDATE_SLIDE',
          targetSlideIndex: context.currentSlideIndex
        }
      ]
    }

    if (isCurrentSlideEdit && rawProposals.length > 0) {
      const currentSlideProposal =
        rawProposals.find(
          (proposal) => proposal.targetSlideIndex === context.currentSlideIndex
        ) || rawProposals[0]
      action = 'UPDATE_SLIDE'
      rawProposals = [
        {
          ...currentSlideProposal,
          action: 'UPDATE_SLIDE',
          targetSlideIndex: context.currentSlideIndex
        }
      ]
    }

    if (isShortHintAddition && rawProposals.length === 0) {
      action = 'CHAT_ONLY'
    } else if (
      !isShortHintAddition &&
      (rawProposals.length > 1 ||
        (isUserAskingBatch && rawProposals.length > 0) ||
        action === 'BATCH_CHANGES')
    ) {
      action = 'BATCH_CHANGES'
    }

    if (isUserAskingToCreate && action === 'UPDATE_SLIDE') {
      action = 'CREATE_SLIDE'
    }

    // Chuẩn hóa từng proposal trong mảng
    const proposals: AiSlideProposal[] = rawProposals.map((p, idx) => {
      let pAction: 'CREATE_SLIDE' | 'UPDATE_SLIDE' =
        p.action === 'CREATE_SLIDE' ? 'CREATE_SLIDE' : 'UPDATE_SLIDE'
      if (isShortHintAddition) {
        pAction = 'UPDATE_SLIDE'
      } else if (isUserAskingToCreate) {
        pAction = 'CREATE_SLIDE'
      } else if (isUserAskingToEdit && !isUserAskingToCreate) {
        pAction = 'UPDATE_SLIDE'
      }
      const pTargetIndex =
        typeof p.targetSlideIndex === 'number' &&
        p.targetSlideIndex >= 0 &&
        p.targetSlideIndex < context.totalSlides
          ? p.targetSlideIndex
          : context.currentSlideIndex
      const catalogSlide = context.slidesCatalog?.find(
        (slide) => slide.slideNumber - 1 === pTargetIndex
      )
      const originalSlide: Record<string, unknown> | undefined =
        pTargetIndex === context.currentSlideIndex && context.currentSlide
          ? context.currentSlide
          : catalogSlide
            ? { ...catalogSlide }
            : undefined
      // Chỉ đổi màu: áp màu lên slide cũ, giữ nguyên đối tượng và câu chữ (NEW-2).
      const keepsColorsOnly =
        isStyleOnly &&
        isCurrentSlideEdit &&
        Array.isArray(originalSlide?.components)
      const slideData =
        isShortHintAddition && originalSlide
          ? mergeShortHintIntoSlide(
              originalSlide,
              p.proposedSlide || {},
              requestedHintLabel
            )
          : keepsColorsOnly
            ? applySlideColorPatch(
                originalSlide!,
                p.proposedSlide || {},
                context.theme
              )
            : p.proposedSlide || {}
      const slideTitle = String(slideData.title || '').toLowerCase()
      const slideHeader = String(slideData.header || '').toLowerCase()
      const hasCodeSignal =
        Boolean(slideData.codeSnippet) ||
        Boolean(slideData.code) ||
        slideTitle.includes('code') ||
        slideTitle.includes('cài đặt') ||
        slideHeader.includes('code')

      const normalizedSlide: Record<string, unknown> = {
        ...slideData,
        bullets: Array.isArray(slideData.bullets) ? slideData.bullets : [],
        layout:
          (slideData.layout as string) ||
          (slideData.contentLayout as string) ||
          (hasCodeSignal ? 'code' : 'cards'),
        id:
          (pAction === 'UPDATE_SLIDE'
            ? (originalSlide?.id as string)
            : undefined) ||
          (slideData.id as string) ||
          `slide-${crypto.randomUUID()}`
      }
      // Dựng lại nội dung theo layout, sau đó giữ lại đối tượng và định dạng của người dùng.
      const slideComps =
        (isShortHintAddition || keepsColorsOnly) &&
        Array.isArray(normalizedSlide.components)
          ? normalizedSlide.components
          : buildSlideComponents(normalizedSlide, context.theme)

      return {
        id: `prop-${Date.now()}-${idx}`,
        action: pAction,
        targetSlideIndex: pTargetIndex,
        proposedSlide: {
          ...normalizedSlide,
          components:
            pAction === 'UPDATE_SLIDE' &&
            originalSlide &&
            !keepsColorsOnly &&
            !isShortHintAddition
              ? preserveSlideComponents(originalSlide, slideComps)
              : slideComps
        },
        summary: p.summary?.trim() || `Đề xuất cho Slide ${pTargetIndex + 1}`
      }
    })

    // Sắp xếp proposals theo targetSlideIndex tăng dần để đảm bảo thứ tự chèn slide chuẩn xác
    proposals.sort((a, b) => a.targetSlideIndex - b.targetSlideIndex)
    // Không có slide đề xuất thì chỉ là câu trả lời, không được tính phí chỉnh sửa.
    if (proposals.length === 0) action = 'CHAT_ONLY'

    const primaryProposal = proposals[0]
    const targetSlideIndex = primaryProposal
      ? primaryProposal.targetSlideIndex
      : typeof parsed.targetSlideIndex === 'number' &&
          parsed.targetSlideIndex >= 0 &&
          parsed.targetSlideIndex < context.totalSlides
        ? parsed.targetSlideIndex
        : context.currentSlideIndex

    const proposedSlide = primaryProposal
      ? primaryProposal.proposedSlide
      : undefined

    return {
      thought: parsed.thought?.trim(),
      reply,
      action,
      targetSlideIndex,
      proposedSlide,
      proposals,
      updatedSummary: parsed.updatedSummary?.trim()
    }
  } catch (err) {
    if (signal?.aborted) throw signal.reason
    if (err instanceof AppError) throw err
    logger.error({ err }, 'ai.chatAndProposeSlideEdit failed')
    throw new AppError('Lỗi kết nối tới dịch vụ AI của Google', 502)
  }
}
