import { useEffect, useState } from 'react'
import { Modal } from '@/components/ui/Modal'
import { useToast } from '@/components/ui/Toast'
import { requestError } from '@/lib/requestError'
import { sharingApi, type LectureShare } from '../api/sharing.api'

export const LectureShareDialog = ({
  lectureId,
  onClose
}: {
  lectureId: string
  onClose: () => void
}) => {
  const [shares, setShares] = useState<LectureShare[]>([])
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<LectureShare['role']>('viewer')
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const { showToast } = useToast()
  useEffect(() => {
    const controller = new AbortController()
    sharingApi
      .list(lectureId, controller.signal)
      .then((items) => {
        if (!controller.signal.aborted) {
          setShares(items)
          setLoaded(true)
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          showToast(
            requestError(error, 'Không tải được danh sách chia sẻ'),
            'error'
          )
      })
    return () => controller.abort()
  }, [lectureId, showToast])
  const change = async (action: () => Promise<LectureShare[]>) => {
    if (busy) return
    setBusy(true)
    try {
      setShares(await action())
      setEmail('')
    } catch (error) {
      showToast(requestError(error, 'Không cập nhật được chia sẻ'), 'error')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal open onClose={onClose} title='Chia sẻ bài giảng' dismissible={!busy}>
      <form
        className='flex flex-wrap gap-2'
        onSubmit={(event) => {
          event.preventDefault()
          void change(() => sharingApi.save(lectureId, email, role))
        }}
      >
        <input
          required
          type='email'
          aria-label='Email người dùng'
          placeholder='Email người dùng'
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          className='min-w-0 flex-1 rounded border p-2 text-sm'
        />
        <select
          aria-label='Quyền truy cập'
          value={role}
          onChange={(event) =>
            setRole(event.target.value as LectureShare['role'])
          }
          className='rounded border p-2 text-sm'
        >
          <option value='viewer'>Chỉ xem</option>
          <option value='editor'>Chỉnh sửa</option>
        </select>
        <button
          disabled={busy || !loaded}
          type='submit'
          className='rounded bg-brand-ink px-3 text-sm text-white disabled:opacity-50'
        >
          Chia sẻ
        </button>
      </form>
      <p className='my-3 text-xs text-stone-500'>
        Người được cấp quyền chỉnh sửa có thể dùng AI bằng credit của họ. Chỉ
        chủ sở hữu được chia sẻ, di chuyển hoặc xóa bài giảng.
      </p>
      <div className='space-y-2'>
        {!loaded && <p role='status'>Đang tải quyền truy cập...</p>}
        {shares.map((share) => (
          <div
            key={share.userId}
            className='flex flex-wrap items-center gap-2 rounded border p-2 text-sm'
          >
            <span className='min-w-0 flex-1 break-all'>{share.email}</span>
            <select
              aria-label={`Quyền của ${share.email}`}
              disabled={busy}
              value={share.role}
              onChange={(event) =>
                void change(() =>
                  sharingApi.save(
                    lectureId,
                    share.email,
                    event.target.value as LectureShare['role']
                  )
                )
              }
              className='rounded border p-1'
            >
              <option value='viewer'>Chỉ xem</option>
              <option value='editor'>Chỉnh sửa</option>
            </select>
            <button
              type='button'
              disabled={busy}
              onClick={() =>
                void change(() => sharingApi.remove(lectureId, share.userId))
              }
              className='text-red-700'
            >
              Thu hồi
            </button>
          </div>
        ))}
        {loaded && shares.length === 0 && (
          <p className='text-sm text-stone-500'>Chưa chia sẻ với ai.</p>
        )}
      </div>
    </Modal>
  )
}
