import request from 'supertest'
import jwt from 'jsonwebtoken'
import { app } from '@/app'
import { setupTestDb } from '../testDb'
import { UserModel } from '@/models/user.model'
import { LectureModel } from '@/models/lecture.model'

describe('Integration Tests — Lectures (/api/v1/lectures)', () => {
  setupTestDb()

  const createTestUser = async () => {
    const user = await UserModel.create({
      name: 'Lecture User',
      email: `user-${crypto.randomUUID()}@example.com`,
      passwordHash: 'hashed_password',
      role: 'user',
      creditBalance: 100
    })
    const userId = user._id.toString()
    const userToken = jwt.sign(
      {
        id: userId,
        role: user.role,
        type: 'access',
        sessionId: crypto.randomUUID(),
        tokenVersion: user.tokenVersion ?? 0
      },
      process.env.JWT_SECRET!
    )
    return { user, userId, userToken }
  }

  describe('Auth Guard', () => {
    it('GET /api/v1/lectures trả 401 khi chưa đăng nhập', async () => {
      const res = await request(app).get('/api/v1/lectures')
      expect(res.status).toBe(401)
      expect(res.body.success).toBe(false)
    })

    it('POST /api/v1/lectures/blank trả 401 khi chưa đăng nhập', async () => {
      const res = await request(app).post('/api/v1/lectures/blank').send({})
      expect(res.status).toBe(401)
    })
  })

  describe('Lecture Operations', () => {
    it('POST /api/v1/lectures/blank tạo bài giảng trống thành công và lưu vào DB', async () => {
      const { userToken, userId } = await createTestUser()

      const res = await request(app)
        .post('/api/v1/lectures/blank')
        .set('Authorization', `Bearer ${userToken}`)
        .send({ title: 'Bài giảng Node.js cơ bản' })

      expect(res.status).toBe(201)
      expect(res.body.success).toBe(true)
      expect(res.body.data.title).toBe('Bài giảng Node.js cơ bản')

      const lectureInDb = await LectureModel.findById(res.body.data._id)
      expect(lectureInDb).not.toBeNull()
      expect(lectureInDb?.title).toBe('Bài giảng Node.js cơ bản')
      expect(lectureInDb?.userId.toString()).toBe(userId)
      expect(lectureInDb?.slides).toHaveLength(1)
    })

    it('GET /api/v1/lectures trả danh sách bài giảng thực tế của người dùng từ DB', async () => {
      const { userToken, userId } = await createTestUser()

      await LectureModel.create([
        {
          userId,
          title: 'Bài giảng 1',
          slides: [{ id: 's1' }]
        },
        {
          userId,
          title: 'Bài giảng 2',
          slides: [{ id: 's2' }]
        }
      ])

      const res = await request(app)
        .get('/api/v1/lectures?page=1&limit=10')
        .set('Authorization', `Bearer ${userToken}`)

      expect(res.status).toBe(200)
      expect(res.body.success).toBe(true)
      expect(res.body.data.items).toHaveLength(2)
      expect(res.body.data.total).toBe(2)
    })

    it('GET /api/v1/lectures/:id trả chi tiết bài giảng từ DB', async () => {
      const { userToken, userId } = await createTestUser()

      const lecture = await LectureModel.create({
        userId,
        title: 'Bài giảng Chi Tiết',
        slides: [{ id: 's1' }]
      })

      const res = await request(app)
        .get(`/api/v1/lectures/${lecture._id}`)
        .set('Authorization', `Bearer ${userToken}`)

      expect(res.status).toBe(200)
      expect(res.body.success).toBe(true)
      expect(res.body.data._id).toBe(lecture._id.toString())
      expect(res.body.data.title).toBe('Bài giảng Chi Tiết')
    })

    it('DELETE /api/v1/lectures/:id chuyển bài giảng vào thùng rác và cập nhật deletedAt trong DB', async () => {
      const { userToken, userId } = await createTestUser()

      const lecture = await LectureModel.create({
        userId,
        title: 'Bài giảng Cần Xóa',
        slides: [{ id: 's1' }]
      })

      const res = await request(app)
        .delete(`/api/v1/lectures/${lecture._id}`)
        .set('Authorization', `Bearer ${userToken}`)

      expect(res.status).toBe(200)
      expect(res.body.success).toBe(true)

      const lectureInDb = await LectureModel.findById(lecture._id)
      expect(lectureInDb).not.toBeNull()
      expect(lectureInDb?.deletedAt).toBeInstanceOf(Date)

      const listRes = await request(app)
        .get('/api/v1/lectures')
        .set('Authorization', `Bearer ${userToken}`)

      expect(listRes.status).toBe(200)
      expect(listRes.body.success).toBe(true)
      const itemIds = listRes.body.data.items.map(
        (item: { _id: string }) => item._id
      )
      expect(itemIds).not.toContain(lecture._id.toString())
    })

    it('DELETE /api/v1/lectures/:id/permanent xóa vĩnh viễn bài giảng khỏi DB', async () => {
      const { userToken, userId } = await createTestUser()

      const lecture = await LectureModel.create({
        userId,
        title: 'Bài giảng Cần Xóa Vĩnh Viễn',
        slides: [{ id: 's-perm-1' }],
        deletedAt: new Date()
      })

      const res = await request(app)
        .delete(`/api/v1/lectures/${lecture._id}/permanent`)
        .set('Authorization', `Bearer ${userToken}`)

      expect(res.status).toBe(200)
      expect(res.body.success).toBe(true)

      const lectureInDb = await LectureModel.findById(lecture._id)
      expect(lectureInDb).toBeNull()
    })
  })

  describe('Data Isolation & IDOR Protection', () => {
    it('User A không thể xem chi tiết bài giảng của User B (GET /api/v1/lectures/:id)', async () => {
      const { userToken: userAToken } = await createTestUser()
      const { userId: userBId } = await createTestUser()

      const lectureB = await LectureModel.create({
        userId: userBId,
        title: 'Bài giảng riêng tư của User B',
        slides: [{ id: 's-b-1' }]
      })

      const res = await request(app)
        .get(`/api/v1/lectures/${lectureB._id}`)
        .set('Authorization', `Bearer ${userAToken}`)

      expect(res.status).toBe(403)
      expect(res.body.success).toBe(false)
    })

    it('User A không thể sửa bài giảng của User B (PATCH /api/v1/lectures/:id)', async () => {
      const { userToken: userAToken } = await createTestUser()
      const { userId: userBId } = await createTestUser()

      const lectureB = await LectureModel.create({
        userId: userBId,
        title: 'Bài giảng riêng tư của User B',
        slides: [{ id: 's-b-1' }]
      })

      const res = await request(app)
        .patch(`/api/v1/lectures/${lectureB._id}`)
        .set('Authorization', `Bearer ${userAToken}`)
        .send({ title: 'Hacked title' })

      expect(res.status).toBe(403)
      expect(res.body.success).toBe(false)

      const lectureInDb = await LectureModel.findById(lectureB._id)
      expect(lectureInDb?.title).toBe('Bài giảng riêng tư của User B')
    })

    it('User A không thể xóa bài giảng của User B (DELETE /api/v1/lectures/:id) và DB không bị biến đổi', async () => {
      const { userToken: userAToken } = await createTestUser()
      const { userId: userBId } = await createTestUser()

      const lectureB = await LectureModel.create({
        userId: userBId,
        title: 'Bài giảng riêng tư của User B',
        slides: [{ id: 's-b-1' }]
      })

      const res = await request(app)
        .delete(`/api/v1/lectures/${lectureB._id}`)
        .set('Authorization', `Bearer ${userAToken}`)

      expect(res.status).toBe(403)
      expect(res.body.success).toBe(false)

      const lectureInDb = await LectureModel.findById(lectureB._id)
      expect(lectureInDb).not.toBeNull()
      expect(lectureInDb?.deletedAt).toBeNull()
    })

    it('User A không thể xóa vĩnh viễn bài giảng của User B (DELETE /api/v1/lectures/:id/permanent) và DB không bị xóa', async () => {
      const { userToken: userAToken } = await createTestUser()
      const { userId: userBId } = await createTestUser()

      const lectureB = await LectureModel.create({
        userId: userBId,
        title: 'Bài giảng riêng tư của User B',
        slides: [{ id: 's-b-1' }]
      })

      const res = await request(app)
        .delete(`/api/v1/lectures/${lectureB._id}/permanent`)
        .set('Authorization', `Bearer ${userAToken}`)

      expect(res.status).toBe(403)
      expect(res.body.success).toBe(false)

      const lectureInDb = await LectureModel.findById(lectureB._id)
      expect(lectureInDb).not.toBeNull()
    })
  })
  describe('Sharing permissions', () => {
    it('concurrent saves with the same revision cannot overwrite each other', async () => {
      const owner = await createTestUser()
      const lecture = await LectureModel.create({
        userId: owner.userId,
        title: 'Original',
        slides: []
      })
      const save = (title: string) =>
        request(app)
          .patch(`/api/v1/lectures/${lecture._id}/autosave`)
          .set('Authorization', `Bearer ${owner.userToken}`)
          .send({ revision: 0, title })
      const responses = await Promise.all([save('First'), save('Second')])
      expect(responses.map((response) => response.status).sort()).toEqual([
        200, 409
      ])
      const saved = await LectureModel.findById(lecture._id)
      expect(saved?.revision).toBe(1)
      expect(saved?.title).toBe(
        responses.find((response) => response.status === 200)!.body.data.lecture
          .title
      )
    })
    it('editor cannot grant permissions or change the owner through autosave', async () => {
      const owner = await createTestUser(),
        editor = await createTestUser(),
        stranger = await createTestUser()
      const lecture = await LectureModel.create({
        userId: owner.userId,
        title: 'Original',
        sharedWith: [{ userId: editor.userId, role: 'editor' }]
      })
      const url = `/api/v1/lectures/${lecture._id}`
      const auth = `Bearer ${editor.userToken}`
      await request(app)
        .get(`${url}/shares`)
        .set('Authorization', auth)
        .expect(403)
      await request(app)
        .post(`${url}/shares`)
        .set('Authorization', auth)
        .send({ email: stranger.user.email, role: 'editor' })
        .expect(403)
      await request(app)
        .patch(`${url}/autosave`)
        .set('Authorization', auth)
        .send({
          revision: 0,
          title: 'Allowed edit',
          userId: editor.userId,
          sharedWith: [{ userId: stranger.userId, role: 'editor' }],
          access: 'owner'
        })
        .expect(200)
      const saved = await LectureModel.findById(lecture._id)
      expect(String(saved?.userId)).toBe(owner.userId)
      expect(saved?.sharedWith.map((share) => String(share.userId))).toEqual([
        editor.userId
      ])
      await request(app)
        .get(url)
        .set('Authorization', `Bearer ${stranger.userToken}`)
        .expect(403)
    })
    it('trashed lectures do not remain readable or appear in the shared library', async () => {
      const owner = await createTestUser(),
        viewer = await createTestUser()
      const lecture = await LectureModel.create({
        userId: owner.userId,
        title: 'Trashed',
        deletedAt: new Date(),
        sharedWith: [{ userId: viewer.userId, role: 'viewer' }]
      })
      const auth = `Bearer ${viewer.userToken}`
      await request(app)
        .get(`/api/v1/lectures/${lecture._id}`)
        .set('Authorization', auth)
        .expect(404)
      const shared = await request(app)
        .get('/api/v1/lectures/shared-with-me')
        .set('Authorization', auth)
        .expect(200)
      expect(shared.body.data).toEqual([])
    })
    it('owner shares, viewer cannot write, editor can save, revocation removes access', async () => {
      const owner = await createTestUser()
      const guest = await createTestUser()
      const lecture = await LectureModel.create({
        userId: owner.userId,
        title: 'Shared lecture',
        slides: [{ id: 's1', title: 'Original' }]
      })
      const url = `/api/v1/lectures/${lecture._id}`
      const asOwner = `Bearer ${owner.userToken}`
      const asGuest = `Bearer ${guest.userToken}`
      await request(app).get(url).set('Authorization', asGuest).expect(403)
      await request(app)
        .post(`${url}/shares`)
        .set('Authorization', asOwner)
        .send({ email: guest.user.email, role: 'viewer' })
        .expect(200)
      const shared = await request(app)
        .get('/api/v1/lectures/shared-with-me')
        .set('Authorization', asGuest)
        .expect(200)
      expect(shared.body.data).toEqual([
        expect.objectContaining({ _id: String(lecture._id), access: 'viewer' })
      ])
      const read = await request(app)
        .get(url)
        .set('Authorization', asGuest)
        .expect(200)
      expect(read.body.data.access).toBe('viewer')
      await request(app)
        .patch(`${url}/autosave`)
        .set('Authorization', asGuest)
        .send({ revision: 0, title: 'Forbidden' })
        .expect(403)
      await request(app)
        .post(`${url}/ai-chat`)
        .set('Authorization', asGuest)
        .send({ message: 'Viết lại slide' })
        .expect(403)
      expect((await LectureModel.findById(lecture._id))?.title).toBe(
        'Shared lecture'
      )
      expect((await UserModel.findById(guest.userId))?.creditBalance).toBe(100)
      await request(app)
        .post(`${url}/shares`)
        .set('Authorization', asOwner)
        .send({ email: guest.user.email, role: 'editor' })
        .expect(200)
      await request(app)
        .patch(`${url}/autosave`)
        .set('Authorization', asGuest)
        .send({ revision: 0, title: 'Edited' })
        .expect(200)
      expect((await LectureModel.findById(lecture._id))?.title).toBe('Edited')
      await request(app)
        .delete(`${url}/shares/${guest.userId}`)
        .set('Authorization', asOwner)
        .expect(200)
      await request(app).get(url).set('Authorization', asGuest).expect(403)
      await request(app)
        .patch(`${url}/autosave`)
        .set('Authorization', asGuest)
        .send({ revision: 1, title: 'Revoked' })
        .expect(403)
    })
  })
})
