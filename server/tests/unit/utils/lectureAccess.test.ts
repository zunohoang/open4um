import { getLectureAccess } from '@/utils/lectureAccess'

const lecture = {
  userId: 'owner',
  sharedWith: [
    { userId: 'reader', role: 'viewer' },
    { userId: 'writer', role: 'editor' }
  ]
}

describe('lecture access', () => {
  it.each([
    ['owner', 'owner'],
    ['reader', 'viewer'],
    ['writer', 'editor'],
    ['stranger', null]
  ])('%s receives %s', (user, access) =>
    expect(getLectureAccess(lecture, user)).toBe(access)
  )
  it('supports old lectures with no shares', () => {
    expect(getLectureAccess({ userId: 'owner' }, 'reader')).toBeNull()
  })
})
