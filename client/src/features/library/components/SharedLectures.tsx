import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { sharingApi, type SharedLecture } from '../api/sharing.api'

export const SharedLectures = () => {
  const [items, setItems] = useState<SharedLecture[]>([])
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    sharingApi
      .shared(controller.signal)
      .then((lectures) => {
        if (!controller.signal.aborted) setItems(lectures)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [])
  if (!items.length && !failed) return null
  return (
    <section className='mb-7'>
      <h2 className='mb-3 text-lg font-semibold text-brand-ink'>
        Được chia sẻ với tôi
      </h2>
      {failed && (
        <p role='alert' className='text-sm text-red-700'>
          Không tải được bài giảng được chia sẻ. Vui lòng tải lại trang.
        </p>
      )}
      <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-3'>
        {items.map((lecture) => (
          <Link
            key={lecture._id}
            to={`/editor/${lecture._id}`}
            className='rounded border border-stone-300 bg-white p-4 hover:border-brand-rust'
          >
            <span className='block font-semibold'>{lecture.title}</span>
            <span className='text-xs text-stone-500'>
              {lecture.access === 'viewer' ? 'Chỉ xem' : 'Có thể chỉnh sửa'}
            </span>
          </Link>
        ))}
      </div>
    </section>
  )
}
