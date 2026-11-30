import { LECTURE_SHARE_INDEX } from '@/models/lecture.model'
import type { Migration } from '@/migrations/types'

const migration: Migration = {
  id: '20261130_lecture_sharing_index',
  async up({ db }) {
    await db.collection('lectures').createIndex(LECTURE_SHARE_INDEX.fields, {
      name: LECTURE_SHARE_INDEX.name
    })
  },
  async down({ db }) {
    try {
      await db.collection('lectures').dropIndex(LECTURE_SHARE_INDEX.name)
    } catch (error) {
      if ((error as { code?: number }).code !== 27) throw error
    }
  }
}
export default migration
