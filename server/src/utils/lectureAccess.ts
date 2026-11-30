export type LectureAccess = 'owner' | 'editor' | 'viewer'

export const getLectureAccess = (
  lecture: {
    userId: unknown
    sharedWith?: Array<{ userId: unknown; role: string }>
  },
  userId: string
): LectureAccess | null => {
  if (String(lecture.userId) === userId) return 'owner'
  const role = lecture.sharedWith?.find(
    (share) => String(share.userId) === userId
  )?.role
  return role === 'editor' || role === 'viewer' ? role : null
}
