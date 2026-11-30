import express from 'express'
import request from 'supertest'
import { lectureRouter } from '@/routes/lecture.routes'
import { requestContextMiddleware } from '@/middlewares/requestContext.middleware'
import { errorMiddleware } from '@/middlewares/error.middleware'

const mockGuest = 'b'.repeat(24)
let mockActor = mockGuest
let mockShared = true
const mockTargetLookup = jest.fn()
const mockId = 'a'.repeat(24)
const mockOwner = 'c'.repeat(24)
let mockRole: 'viewer' | 'editor' = 'viewer'
const mockWrite = jest.fn()
const mockUserLookup = jest.fn()
const mockLecture = () => ({
  _id: mockId,
  userId: mockOwner,
  deletedAt: null,
  revision: 0,
  title: 'Shared',
  slides: [],
  sharedWith: mockShared ? [{ userId: mockGuest, role: mockRole }] : [],
  toObject() {
    return {
      _id: mockId,
      userId: mockOwner,
      title: 'Shared',
      slides: [],
      sharedWith: this.sharedWith
    }
  }
})
jest.mock('@/middlewares/auth.middleware', () => ({
  requireAuth: (req: any, _res: any, next: () => void) => {
    req.user = { id: mockActor, role: 'user' }
    next()
  },
  requireUser: (_req: any, _res: any, next: () => void) => next()
}))
jest.mock('@/models/lecture.model', () => ({
  LectureModel: {
    findOne: async (filter: Record<string, unknown>) =>
      filter.userId
        ? String(filter.userId) === mockOwner
          ? mockLecture()
          : null
        : mockActor === mockOwner || mockShared
          ? mockLecture()
          : null,
    exists: async () => true,
    findOneAndUpdate: (...args: unknown[]) => mockWrite(...args),
    updateOne: (...args: unknown[]) => mockWrite(...args),
    deleteOne: (...args: unknown[]) => mockWrite(...args)
  }
}))
jest.mock('@/models/user.model', () => ({
  UserModel: {
    findById: (...args: unknown[]) => mockUserLookup(...args),
    findOne: (...args: unknown[]) => mockTargetLookup(...args),
    find: () => ({
      select: () => ({
        lean: async () => [{ _id: mockGuest, email: 'guest@example.test' }]
      })
    })
  }
}))
jest.mock('@/lib/redis', () => ({
  redis: {
    set: jest.fn().mockResolvedValue('OK'),
    get: jest.fn().mockResolvedValue(null)
  }
}))
const app = express()
app.use(express.json(), requestContextMiddleware)
app.use('/lectures', lectureRouter)
app.use(errorMiddleware)

describe('shared lecture route enforcement', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRole = 'viewer'
    mockActor = mockGuest
    mockShared = true
    mockWrite.mockReset().mockResolvedValue({ matchedCount: 1 })
    mockTargetLookup.mockReset().mockResolvedValue({ _id: mockGuest })
  })
  it('viewer can read and receives access without the member list', async () => {
    const response = await request(app).get(`/lectures/${mockId}`).expect(200)
    expect(response.body.data.access).toBe('viewer')
    expect(response.body.data.sharedWith).toBeUndefined()
  })
  it.each([
    ['patch', '', { title: 'Changed' }],
    ['patch', '/autosave', { revision: 0, slides: [] }],
    ['post', '/ai-chat', { message: 'Sửa slide' }],
    ['post', '/duplicate', {}],
    ['delete', '', {}],
    ['delete', '/permanent', {}],
    ['post', '/restore', {}],
    ['post', '/shares', { email: 'someone@example.test', role: 'editor' }],
    ['delete', `/shares/${'d'.repeat(24)}`, {}]
  ])('viewer cannot %s %s', async (method, suffix, body) => {
    const agent = request(app)
    const url = `/lectures/${mockId}${suffix}`
    const response =
      method === 'patch'
        ? await agent.patch(url).send(body)
        : method === 'delete'
          ? await agent.delete(url).send(body)
          : await agent.post(url).send(body)
    expect(response.status).toBe(403)
    expect(mockWrite).not.toHaveBeenCalled()
    expect(mockUserLookup).not.toHaveBeenCalled()
  })
  it('editor can save, with the share role checked in the atomic write', async () => {
    mockRole = 'editor'
    mockWrite.mockResolvedValue({ ...mockLecture(), revision: 1 })
    await request(app)
      .patch(`/lectures/${mockId}/autosave`)
      .send({ revision: 0, title: 'Changed' })
      .expect(200)
    expect(mockWrite.mock.calls[0][0].$and).toEqual([
      {
        $or: [
          { userId: mockActor },
          { sharedWith: { $elemMatch: { userId: mockActor, role: 'editor' } } }
        ]
      }
    ])
  })
  it('owner changes a share role and can revoke access', async () => {
    mockActor = mockOwner
    mockWrite.mockImplementation(async (_filter, update) => {
      if (update.$set?.['sharedWith.$.role'])
        mockRole = update.$set['sharedWith.$.role']
      if (update.$pull) mockShared = false
      return { matchedCount: 1 }
    })
    const changed = await request(app)
      .post(`/lectures/${mockId}/shares`)
      .send({ email: 'GUEST@example.test', role: 'editor' })
      .expect(200)
    expect(mockTargetLookup).toHaveBeenCalledWith({
      email: 'guest@example.test'
    })
    expect(changed.body.data).toEqual([
      expect.objectContaining({ userId: mockGuest, role: 'editor' })
    ])
    await request(app)
      .delete(`/lectures/${mockId}/shares/${mockGuest}`)
      .expect(200)
    mockActor = mockGuest
    await request(app).get(`/lectures/${mockId}`).expect(403)
    await request(app)
      .patch(`/lectures/${mockId}/autosave`)
      .send({ revision: 0, title: 'Revoked' })
      .expect(403)
  })
  it('owner cannot share with an unknown email', async () => {
    mockActor = mockOwner
    mockTargetLookup.mockResolvedValue(null)
    await request(app)
      .post(`/lectures/${mockId}/shares`)
      .send({ email: 'missing@example.test', role: 'viewer' })
      .expect(404)
    expect(mockWrite).not.toHaveBeenCalled()
  })
  it('editor cannot administer shares', async () => {
    mockRole = 'editor'
    await request(app)
      .post(`/lectures/${mockId}/shares`)
      .send({ email: 'another@example.test', role: 'editor' })
      .expect(403)
    expect(mockWrite).not.toHaveBeenCalled()
  })
})
