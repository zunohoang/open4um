import { Router } from 'express'
import { requireAuth, requireUser } from '@/middlewares/auth.middleware'
import { validate } from '@/middlewares/validate.middleware'
import * as lectureController from '@/controllers/lecture.controller'
import {
  generateOutlineSchema,
  createLectureSchema,
  createBlankLectureSchema,
  updateLectureSchema,
  autosaveLectureSchema,
  aiChatSchema,
  shareLectureSchema,
  uploadImageSchema
} from '@/validators/lecture.validator'

export const lectureRouter = Router()

lectureRouter.use(requireAuth, requireUser)
lectureRouter.post(
  '/generate-outline',
  validate(generateOutlineSchema),
  lectureController.generateOutline
)
lectureRouter.post(
  '/images',
  validate(uploadImageSchema),
  lectureController.uploadImage
)
lectureRouter.get('/trash', lectureController.listTrash)
lectureRouter.get('/counts', lectureController.getLectureCounts)
lectureRouter.get('/', lectureController.listLectures)
lectureRouter.post(
  '/',
  validate(createLectureSchema),
  lectureController.createLecture
)
lectureRouter.post(
  '/blank',
  validate(createBlankLectureSchema),
  lectureController.createBlankLecture
)
lectureRouter.get('/shared-with-me', lectureController.listSharedLectures)
lectureRouter.get('/:id/shares', lectureController.listLectureShares)
lectureRouter.post(
  '/:id/shares',
  validate(shareLectureSchema),
  lectureController.shareLecture
)
lectureRouter.delete(
  '/:id/shares/:userId',
  lectureController.removeLectureShare
)
lectureRouter.get('/:id', lectureController.getLecture)
lectureRouter.patch(
  '/:id',
  validate(updateLectureSchema),
  lectureController.updateLecture
)
lectureRouter.patch(
  '/:id/autosave',
  validate(autosaveLectureSchema),
  lectureController.autosaveLecture
)
lectureRouter.post(
  '/:id/ai-chat',
  validate(aiChatSchema),
  lectureController.aiChat
)
lectureRouter.post('/:id/duplicate', lectureController.duplicateLecture)
lectureRouter.delete('/:id', lectureController.deleteLecture)
lectureRouter.delete('/:id/permanent', lectureController.hardDeleteLecture)
lectureRouter.post('/:id/restore', lectureController.restoreLecture)
