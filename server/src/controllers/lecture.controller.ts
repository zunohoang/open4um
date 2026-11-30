import { getLectureAccess } from '@/utils/lectureAccess'
import { asyncHandler } from '@/utils/asyncHandler'
import { ok, okPaginated } from '@/utils/response'
import * as lectureService from '@/services/lecture.service'
import { withAiRequest } from '@/utils/aiRequest'

export const generateOutline = asyncHandler(async (req, res) => {
  await withAiRequest(
    req,
    res,
    req.body.feedback && req.body.currentOutline
      ? 'outline-feedback'
      : 'outline',
    (signal) =>
      lectureService.generateOutline(
        req.user.id,
        req.body.prompt,
        {
          feedback: req.body.feedback,
          currentOutline: req.body.currentOutline,
          lectureId: req.body.lectureId
        },
        signal
      )
  )
})

export const createLecture = asyncHandler(async (req, res) => {
  await withAiRequest(req, res, 'lecture', (signal) =>
    lectureService.createLecture(req.user.id, req.body, signal)
  )
})

export const createBlankLecture = asyncHandler(async (req, res) => {
  const lecture = await lectureService.createBlankLecture(
    req.user.id,
    req.body.title,
    req.body.theme,
    req.body.folderId
  )
  ok(res, lecture, 201)
})

export const listLectures = asyncHandler(async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1)
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20))
  const folderId =
    typeof req.query.folderId === 'string' ? req.query.folderId : undefined
  const search =
    typeof req.query.search === 'string' ? req.query.search : undefined
  const allowedSortFields = new Set(['updatedAt', 'createdAt', 'title'])
  const requestedSort =
    typeof req.query.sortBy === 'string' ? req.query.sortBy : 'updatedAt'
  const sortBy = allowedSortFields.has(requestedSort)
    ? (requestedSort as 'updatedAt' | 'createdAt' | 'title')
    : 'updatedAt'
  const sortOrder = req.query.sortOrder === 'asc' ? 'asc' : 'desc'
  const { items, total } = await lectureService.listLectures({
    userId: req.user.id,
    folderId,
    search,
    sortBy,
    sortOrder,
    page,
    limit,
    summary: req.query.view === 'summary'
  })
  okPaginated(res, items, total, page, limit)
})

export const listTrash = asyncHandler(async (req, res) => {
  const items = await lectureService.listTrash(
    req.user.id,
    req.query.view === 'summary'
  )
  ok(res, items)
})

export const getLectureCounts = asyncHandler(async (req, res) => {
  ok(res, await lectureService.getLectureCounts(req.user.id))
})

export const getLecture = asyncHandler(async (req, res) => {
  const lecture = await lectureService.getLecture(
    req.user.id,
    String(req.params.id)
  )
  const result = lecture.toObject()
  const { sharedWith: _shares, ...visible } = result
  void _shares
  ok(res, { ...visible, access: getLectureAccess(lecture, req.user.id) })
})

export const updateLecture = asyncHandler(async (req, res) => {
  const lecture = await lectureService.updateLecture(
    req.user.id,
    String(req.params.id),
    req.body
  )
  ok(res, lecture)
})

export const duplicateLecture = asyncHandler(async (req, res) => {
  const lecture = await lectureService.duplicateLecture(
    req.user.id,
    String(req.params.id)
  )
  ok(res, lecture, 201)
})

export const autosaveLecture = asyncHandler(async (req, res) => {
  const lecture = await lectureService.updateLecture(
    req.user.id,
    String(req.params.id),
    req.body
  )
  ok(
    res,
    req.query.view === 'receipt'
      ? { savedAt: lecture.updatedAt, revision: lecture.revision }
      : { lecture, savedAt: lecture.updatedAt }
  )
})

export const deleteLecture = asyncHandler(async (req, res) => {
  const result = await lectureService.deleteLecture(
    req.user.id,
    String(req.params.id)
  )
  ok(res, result)
})

export const restoreLecture = asyncHandler(async (req, res) => {
  const lecture = await lectureService.restoreLecture(
    req.user.id,
    String(req.params.id)
  )
  ok(res, lecture)
})

export const hardDeleteLecture = asyncHandler(async (req, res) => {
  const result = await lectureService.hardDeleteLecture(
    req.user.id,
    String(req.params.id)
  )
  ok(res, result)
})

export const aiChat = asyncHandler(async (req, res) => {
  await withAiRequest(req, res, 'chat', (signal) =>
    lectureService.aiChatInEditor(
      req.user.id,
      String(req.params.id),
      {
        message: req.body.message,
        slideId: req.body.slideId,
        currentSlide: req.body.currentSlide,
        selectedCompId: req.body.selectedCompId,
        textEdit: req.body.textEdit,
        sourceMaterial: req.body.sourceMaterial,
        history: req.body.history
      },
      signal
    )
  )
})

export const uploadImage = asyncHandler(async (req, res) => {
  const result = await lectureService.uploadImage(req.user.id, req.body.dataUrl)
  ok(res, result, 201)
})

export const listSharedLectures = asyncHandler(async (req, res) => {
  ok(res, await lectureService.listSharedLectures(req.user.id))
})
export const listLectureShares = asyncHandler(async (req, res) => {
  ok(
    res,
    await lectureService.listLectureShares(req.user.id, String(req.params.id))
  )
})
export const shareLecture = asyncHandler(async (req, res) => {
  ok(
    res,
    await lectureService.shareLecture(
      req.user.id,
      String(req.params.id),
      req.body.email,
      req.body.role
    )
  )
})
export const removeLectureShare = asyncHandler(async (req, res) => {
  ok(
    res,
    await lectureService.removeLectureShare(
      req.user.id,
      String(req.params.id),
      String(req.params.userId)
    )
  )
})
