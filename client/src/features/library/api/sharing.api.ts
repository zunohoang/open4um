import { apiClient } from '@/lib/api'

export interface LectureShare {
  userId: string
  email: string
  role: 'viewer' | 'editor'
}
export interface SharedLecture {
  _id: string
  title: string
  access: 'viewer' | 'editor'
}
export const sharingApi = {
  list: async (id: string, signal?: AbortSignal) =>
    (
      await apiClient.get<{ data: LectureShare[] }>(`/lectures/${id}/shares`, {
        signal
      })
    ).data.data,
  save: async (id: string, email: string, role: LectureShare['role']) =>
    (
      await apiClient.post<{ data: LectureShare[] }>(`/lectures/${id}/shares`, {
        email,
        role
      })
    ).data.data,
  remove: async (id: string, userId: string) =>
    (
      await apiClient.delete<{ data: LectureShare[] }>(
        `/lectures/${id}/shares/${userId}`
      )
    ).data.data,
  shared: async (signal?: AbortSignal) =>
    (
      await apiClient.get<{ data: SharedLecture[] }>(
        '/lectures/shared-with-me',
        { signal }
      )
    ).data.data
}
