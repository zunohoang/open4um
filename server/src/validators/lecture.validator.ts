import { z } from 'zod'

const outlineSchema = z.object({
  title: z.string().trim().min(1, 'Tiêu đề outline không được để trống'),
  sections: z.array(
    z.object({
      heading: z.string().trim().min(1, 'Tiêu đề phần không được để trống'),
      bullets: z.array(z.string())
    })
  )
})

export const generateOutlineSchema = z.object({
  prompt: z.string().trim().min(5, 'Yêu cầu prompt phải có ít nhất 5 ký tự'),
  feedback: z.string().trim().min(1, 'Góp ý không được để trống').optional(),
  currentOutline: outlineSchema.optional(),
  lectureId: z.string().optional()
})

export const createLectureSchema = z.object({
  lectureId: z.string().optional(),
  title: z.string().trim().min(1, 'Tiêu đề bài giảng không được để trống'),
  prompt: z.string().optional(),
  theme: z.string().optional(),
  folderId: z.string().nullable().optional(),
  outline: outlineSchema
})

export const createBlankLectureSchema = z.object({
  title: z.string().trim().min(1, 'Tiêu đề bài giảng không được để trống'),
  theme: z.string().optional(),
  folderId: z.string().nullable().optional()
})

export const updateLectureSchema = z.object({
  revision: z.number().int().nonnegative().optional(),
  title: z
    .string()
    .trim()
    .min(1, 'Tiêu đề bài giảng không được để trống')
    .optional(),
  slides: z.array(z.record(z.string(), z.unknown())).optional(),
  theme: z.string().optional(),
  folderId: z.string().nullable().optional(),
  contextSummary: z.string().optional(),
  sourceMaterial: z
    .string()
    .max(10000, 'Tài liệu nguồn không được vượt quá 10.000 ký tự')
    .optional(),
  aiChatHistory: z.array(z.record(z.string(), z.unknown())).optional()
})

export const autosaveLectureSchema = updateLectureSchema.extend({
  revision: z
    .number({
      required_error:
        'Thiếu phiên bản bài giảng. Vui lòng tải lại trước khi lưu.'
    })
    .int()
    .nonnegative()
})

const aiChatSlideSnapshotSchema = z
  .object({
    id: z.string().min(1).max(200),
    title: z.string().max(1000).optional(),
    subtitle: z.string().max(5000).optional(),
    header: z.string().max(1000).optional(),
    footer: z.string().max(1000).optional(),
    bullets: z.array(z.string().max(5000)).max(100).optional(),
    contentItems: z
      .array(z.record(z.string(), z.unknown()))
      .max(100)
      .optional(),
    components: z
      .array(
        z
          .object({
            id: z.string().min(1).max(200),
            type: z.enum([
              'title',
              'subtitle',
              'text',
              'bullets',
              'quote',
              'image',
              'shape'
            ]),
            content: z.string().max(10000)
          })
          .passthrough()
      )
      .max(300)
      .optional()
  })
  .passthrough()

export const aiChatSchema = z.object({
  message: z
    .string()
    .trim()
    .min(1, 'Nội dung tin nhắn không được để trống')
    .max(3000, 'Nội dung tin nhắn không được quá 3000 ký tự'),
  slideId: z.string().optional(),
  currentSlide: aiChatSlideSnapshotSchema.optional(),
  selectedCompId: z.string().optional(),
  textEdit: z
    .object({
      action: z.enum(['rewrite', 'shorten', 'expand']),
      start: z.number().int().nonnegative(),
      end: z.number().int().positive().max(10000)
    })
    .refine((range) => range.end > range.start, 'Đoạn văn bản không hợp lệ')
    .optional(),
  sourceMaterial: z.string().max(10000).optional(),
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        text: z.string()
      })
    )
    .optional()
})

export const uploadImageSchema = z.object({
  dataUrl: z.string().min(1, 'Dữ liệu ảnh không được để trống')
})

export const shareLectureSchema = z.object({
  email: z.string().trim().email('Email không hợp lệ').toLowerCase(),
  role: z.enum(['viewer', 'editor'])
})
