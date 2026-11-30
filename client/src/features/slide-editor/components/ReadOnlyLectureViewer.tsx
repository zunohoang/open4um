import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ExportModal } from '@/features/export/components/ExportModal'
import { SlideView } from '@/features/presentation/components/SlideView'
import { SlidePreview } from '@/features/library/components/SlidePreview'
import { useToast } from '@/components/ui/Toast'
import type { Lecture } from '@/lib/types'

export const ReadOnlyLectureViewer = ({
  lecture,
  index,
  onSelect
}: {
  lecture: Lecture
  index: number
  onSelect: (index: number) => void
}) => {
  const [exportOpen, setExportOpen] = useState(false)
  const navigate = useNavigate()
  const { showToast } = useToast()
  return (
    <div className='flex h-screen flex-col bg-brand-paper'>
      <header className='flex flex-wrap items-center gap-3 bg-brand-ink p-3 text-sm text-white'>
        <button type='button' onClick={() => navigate('/library')}>
          ← Thư viện
        </button>
        <span className='min-w-0 flex-1 truncate'>{lecture.title}</span>
        <span className='rounded bg-white/20 px-2 py-1'>Chỉ xem</span>
        <button
          type='button'
          onClick={() =>
            navigate(`/presentation/${lecture._id}`, {
              state: { lecture, startIndex: index, fromEditor: true }
            })
          }
        >
          Trình chiếu
        </button>
        <button type='button' onClick={() => setExportOpen(true)}>
          Xuất file
        </button>
      </header>
      <main className='flex min-h-0 flex-1 items-center justify-center overflow-auto p-4'>
        <div data-slide-editor-canvas='true' className='w-full max-w-[960px]'>
          <SlideView
            slide={lecture.slides[index]}
            lectureTheme={lecture.theme}
            style={{ width: '100%', aspectRatio: '16 / 9' }}
          />
        </div>
      </main>
      <div
        className='flex gap-3 border-t px-3 pt-2 text-xs text-stone-400'
        aria-label='Công cụ chỉnh sửa bị khóa'
      >
        {['Thêm slide', 'Xóa slide', 'Nhân bản slide'].map((label) => (
          <button
            key={label}
            type='button'
            disabled
            title='Bạn chỉ có quyền xem'
            className='cursor-not-allowed'
          >
            {label}
          </button>
        ))}
      </div>
      <nav
        aria-label='Danh sách slide'
        className='flex shrink-0 gap-2 overflow-x-auto border-t p-3'
      >
        {lecture.slides.map((slide, slideIndex) => (
          <button
            type='button'
            key={slide.id}
            onClick={() => onSelect(slideIndex)}
            aria-current={index === slideIndex ? 'page' : undefined}
            className={`w-36 shrink-0 border-2 ${index === slideIndex ? 'border-brand-rust' : 'border-transparent'}`}
          >
            <SlidePreview slide={slide} lectureTheme={lecture.theme} />
            <span className='text-xs'>{slideIndex + 1}</span>
          </button>
        ))}
      </nav>
      {exportOpen && (
        <ExportModal
          open
          onClose={() => setExportOpen(false)}
          lecture={lecture}
          initialSlideIndex={index}
          onSuccess={(message) => showToast(message, 'success')}
          onError={(message) => showToast(message, 'error')}
        />
      )}
    </div>
  )
}
