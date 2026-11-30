import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate, useOutletContext } from 'react-router-dom'
import { MoreVertical } from 'lucide-react'
import { lectureApi } from '@/features/library/api/lecture.api'
import { Modal } from '@/components/ui/Modal'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { Pagination } from '@/components/ui/Pagination'
import { useToast } from '@/components/ui'
import { ExportModal } from '@/features/export/components/ExportModal'
import { SharedLectures } from './SharedLectures'
import { SlidePreview } from './SlidePreview'
import type { Folder, LectureSummary } from '@/lib/types'

interface LibraryPageProps {
  viewMode?: 'library' | 'trash'
}

// SRS UC027: đúng 3 tiêu chí sắp xếp
const SORT_OPTIONS = {
  newest: { label: 'Mới nhất', sortBy: 'createdAt', sortOrder: 'desc' },
  oldest: { label: 'Cũ nhất', sortBy: 'createdAt', sortOrder: 'asc' },
  az: { label: 'A-Z', sortBy: 'title', sortOrder: 'asc' }
} as const
type SortOption = keyof typeof SORT_OPTIONS

const LECTURE_DRAG_TYPE = 'application/x-lecture-id'

// SRS UC024: tên tĩnh đổi thành ô nhập; Enter/click ra ngoài để lưu, bỏ trống thì giữ tên cũ
const InlineRename = ({
  value,
  onDone,
  onInvalid,
  className
}: {
  value: string
  onDone: (next: string | null) => void
  onInvalid: () => void
  className?: string
}) => {
  const [draft, setDraft] = useState(value)
  const finishedRef = useRef(false)
  const finish = (next: string | null) => {
    if (finishedRef.current) return
    finishedRef.current = true
    onDone(next)
  }
  const submit = () => {
    if (finishedRef.current) return
    const next = draft.trim()
    finish(next || null)
    if (!next) onInvalid()
  }
  return (
    <input
      autoFocus
      aria-label='Tên mới'
      value={draft}
      maxLength={200}
      onFocus={(e) => e.target.select()}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={submit}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Enter') submit()
        if (e.key === 'Escape') finish(null)
      }}
      className={`w-full border border-orange-700 bg-white px-1 outline-none ${className ?? ''}`}
    />
  )
}

interface ContextMenuState {
  x: number
  y: number
  lecture: LectureSummary
}

// Hàm tính số ngày đếm ngược còn lại (30 ngày kể từ deletedAt)
const getDaysRemaining = (deletedAt: string | null) => {
  if (!deletedAt) return 30
  const deleteTime = new Date(deletedAt).getTime()
  const expiryTime = deleteTime + 30 * 24 * 60 * 60 * 1000
  const now = Date.now()
  const diffMs = expiryTime - now
  const days = Math.ceil(diffMs / (1000 * 60 * 60 * 24))
  return Math.max(0, days)
}

export const LibraryPage = ({ viewMode }: LibraryPageProps) => {
  const { showToast } = useToast()
  const notifySuccess = useCallback(
    (msg: string) => showToast(msg, 'success'),
    [showToast]
  )
  const notifyError = useCallback(
    (msg: string) => showToast(msg, 'error'),
    [showToast]
  )
  const navigate = useNavigate()
  const location = useLocation()

  // Xác định viewMode từ prop hoặc URL pathname
  const activeViewMode: 'library' | 'trash' =
    viewMode || (location.pathname.startsWith('/trash') ? 'trash' : 'library')

  const openCreateLecture = useOutletContext<
    { openCreateLecture?: () => void } | undefined
  >()?.openCreateLecture

  const handleOpen = (lecture: LectureSummary) =>
    navigate(`/editor/${lecture._id}`)
  const handlePresent = (lecture: LectureSummary) =>
    navigate(`/presentation/${lecture._id}`)

  const [lectures, setLectures] = useState<LectureSummary[]>([])
  const [folders, setFolders] = useState<Folder[]>([])
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const [counts, setCounts] = useState({
    total: 0,
    unorganized: 0,
    folders: {} as Record<string, number>
  })
  const [isLoading, setIsLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [search, setSearchInput] = useState('')
  const [selectedFolderId, setFolderFilter] = useState<string | null>(null)
  const [sortOption, setSort] = useState<SortOption>('newest')
  const setSearch = (value: string) => {
    setPage(1)
    setSearchInput(value)
  }
  const setSelectedFolderId = (value: string | null) => {
    setPage(1)
    setFolderFilter(value)
  }
  const setSortOption = (value: SortOption) => {
    setPage(1)
    setSort(value)
  }
  // id bài giảng hoặc `folder:<id>` đang được đổi tên tại chỗ
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [dropTargetId, setDropTargetId] = useState<string | null>(null)

  // State menu chuột phải
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const contextMenuRef = useRef<HTMLDivElement>(null)

  // State Modal tạo thư mục
  const [isFolderModalOpen, setIsFolderModalOpen] = useState(false)
  const [folderNameInput, setFolderNameInput] = useState('')
  const [folderError, setFolderError] = useState<string | null>(null)
  const [isFolderSubmitting, setIsFolderSubmitting] = useState(false)

  // State chuyển thư mục bài giảng
  const [movingLecture, setMovingLecture] = useState<LectureSummary | null>(
    null
  )
  const [targetFolderId, setTargetFolderId] = useState<string>('')

  // State xuất bản bài giảng (Modal lựa chọn ảnh hoặc PDF)
  const [lectureToExport, setLectureToExport] = useState<LectureSummary | null>(
    null
  )

  // State xóa bài giảng / thư mục
  const [lectureToDelete, setLectureToDelete] = useState<string | null>(null)
  const [lectureToPermanentlyDelete, setLectureToPermanentlyDelete] =
    useState<LectureSummary | null>(null)
  const [folderToDelete, setFolderToDelete] = useState<Folder | null>(null)

  // Tải dữ liệu
  const loadControllerRef = useRef<AbortController | null>(null)
  const load = useCallback(async () => {
    loadControllerRef.current?.abort()
    const controller = new AbortController()
    loadControllerRef.current = controller
    const { signal } = controller
    setIsLoading(true)
    setLoadError(false)
    try {
      if (activeViewMode === 'trash') {
        const [trashRes, nextFolders] = await Promise.all([
          lectureApi.trashSummaries(signal),
          lectureApi.folders(signal)
        ])
        if (signal.aborted) return
        setLectures(trashRes)
        setFolders(nextFolders)
      } else {
        const [result, nextFolders, nextCounts] = await Promise.all([
          lectureApi.summaries(
            {
              search: search.trim() || undefined,
              folderId: selectedFolderId || undefined,
              sortBy: SORT_OPTIONS[sortOption].sortBy,
              sortOrder: SORT_OPTIONS[sortOption].sortOrder,
              limit: '24',
              page: String(page)
            },
            signal
          ),
          lectureApi.folders(signal),
          lectureApi.counts(signal)
        ])
        if (signal.aborted) return
        setLectures(result.items)
        setFolders(nextFolders)
        setTotal(result.total)
        setCounts(nextCounts)
        if (page > Math.max(1, Math.ceil(result.total / 24)))
          setPage(Math.max(1, Math.ceil(result.total / 24)))
      }
    } catch {
      if (signal.aborted) return
      setLoadError(true)
      notifyError('Không tải được dữ liệu từ máy chủ')
    } finally {
      if (!signal.aborted) setIsLoading(false)
    }
  }, [search, selectedFolderId, sortOption, page, activeViewMode, notifyError])

  useEffect(() => {
    void load()
    return () => loadControllerRef.current?.abort()
  }, [load])

  // Đóng menu chuột phải khi click ra ngoài hoặc nhấn phím ESC
  useEffect(() => {
    const handleGlobalClick = (event: MouseEvent) => {
      if (
        contextMenuRef.current &&
        !contextMenuRef.current.contains(event.target as Node)
      ) {
        setContextMenu(null)
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setContextMenu(null)
      }
    }

    if (contextMenu) {
      document.addEventListener('mousedown', handleGlobalClick)
      document.addEventListener('keydown', handleKeyDown)
    }
    return () => {
      document.removeEventListener('mousedown', handleGlobalClick)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [contextMenu])

  // Bắt sự kiện chuột phải trên bài giảng
  const handleContextMenu = (e: React.MouseEvent, lecture: LectureSummary) => {
    e.preventDefault()
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      lecture
    })
  }

  // Xử lý mở/đóng menu khi nhấp chuột trái vào nút Kebab ba chấm (...)
  const handleKebabMenuClick = (
    e: React.MouseEvent,
    lecture: LectureSummary
  ) => {
    e.stopPropagation()
    // Nếu menu của chính bài giảng này đang mở, click lại sẽ đóng menu (toggle)
    if (contextMenu?.lecture._id === lecture._id) {
      setContextMenu(null)
      return
    }

    const rect = e.currentTarget.getBoundingClientRect()
    // Canh lề phải của menu khớp với cạnh phải nút (chiều rộng menu w-56 là 224px)
    const menuWidth = 224
    const idealX = rect.right - menuWidth
    const clampedX = Math.max(
      12,
      Math.min(idealX, window.innerWidth - menuWidth - 12)
    )
    const clampedY = Math.min(rect.bottom + 6, window.innerHeight - 280)

    setContextMenu({
      x: clampedX,
      y: clampedY,
      lecture
    })
  }

  // Thao tác Thư mục
  const openCreateFolderModal = () => {
    setFolderNameInput('')
    setFolderError(null)
    setIsFolderModalOpen(true)
  }

  const handleSaveFolder = async () => {
    const trimmed = folderNameInput.trim()
    if (!trimmed) {
      setFolderError('Tên thư mục không được để trống')
      return
    }

    try {
      setIsFolderSubmitting(true)
      await lectureApi.createFolder(trimmed)
      notifySuccess('Đã tạo thư mục mới thành công')
      setIsFolderModalOpen(false)
      void load()
    } catch {
      setFolderError('Không thể lưu thư mục')
    } finally {
      setIsFolderSubmitting(false)
    }
  }

  const handleConfirmDeleteFolder = async () => {
    if (!folderToDelete) return
    try {
      await lectureApi.deleteFolder(folderToDelete._id)
      if (selectedFolderId === folderToDelete._id) {
        setSelectedFolderId('')
      }
      setFolderToDelete(null)
      notifySuccess(
        'Đã xóa thư mục. Các bài giảng bên trong chuyển về Chưa phân loại.'
      )
      void load()
    } catch {
      notifyError('Không thể xóa thư mục')
    }
  }

  // Đổi tên tại chỗ (bài giảng hoặc thư mục); null = bỏ trống/hủy -> giữ tên cũ (UC024 4a)
  const handleRename = async (
    target: { type: 'lecture' | 'folder'; id: string; current: string },
    next: string | null
  ) => {
    setRenamingId(null)
    if (!next || next === target.current) return
    try {
      if (target.type === 'lecture') {
        await lectureApi.update(target.id, { title: next })
      } else {
        await lectureApi.updateFolder(target.id, next)
      }
      notifySuccess('Đã đổi tên thành công')
      void load()
    } catch {
      notifyError('Không thể đổi tên')
    }
  }

  // SRS UC023: kéo thả bài giảng vào thư mục (folderId null = Chưa phân loại)
  const dropProps = (folderId: string | null) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!e.dataTransfer.types.includes(LECTURE_DRAG_TYPE)) return
      e.preventDefault()
      setDropTargetId(folderId ?? 'unorganized')
    },
    onDragLeave: () => setDropTargetId(null),
    onDrop: async (e: React.DragEvent) => {
      e.preventDefault()
      setDropTargetId(null)
      const lectureId = e.dataTransfer.getData(LECTURE_DRAG_TYPE)
      const lecture = lectures.find((l) => l._id === lectureId)
      if (!lecture || (lecture.folderId ?? null) === folderId) return
      try {
        await lectureApi.update(lectureId, { folderId })
        notifySuccess('Đã di chuyển bài giảng thành công')
        void load()
      } catch {
        notifyError('Không thể di chuyển bài giảng')
      }
    }
  })

  // Thao tác Chuyển bài giảng vào thư mục
  const handleMoveLectureToFolder = async () => {
    if (!movingLecture) return
    try {
      await lectureApi.update(movingLecture._id, {
        folderId: targetFolderId || null
      })
      setMovingLecture(null)
      notifySuccess('Đã di chuyển bài giảng thành công')
      void load()
    } catch {
      notifyError('Không thể chuyển bài giảng vào thư mục')
    }
  }

  // Thao tác Nhân bản bài giảng
  const handleDuplicateLecture = async (lectureId: string) => {
    try {
      await lectureApi.duplicate(lectureId)
      notifySuccess('Đã nhân bản bài giảng thành công')
      void load()
    } catch {
      notifyError('Không thể nhân bản bài giảng')
    }
  }
  // Thao tác Soft Delete: Chuyển bài giảng vào thùng rác (đếm ngược 30 ngày)
  const handleConfirmDeleteLecture = async () => {
    if (!lectureToDelete) return
    try {
      await lectureApi.moveToTrash(lectureToDelete)
      setLectureToDelete(null)
      notifySuccess('Đã xóa bài giảng (có thể khôi phục trong Thùng rác)')
      void load()
    } catch {
      notifyError('Không thể chuyển bài giảng vào thùng rác')
    }
  }

  // Thao tác Hard Delete: Xóa vĩnh viễn bài giảng khỏi cơ sở dữ liệu
  const handleConfirmPermanentDeleteLecture = async () => {
    if (!lectureToPermanentlyDelete) return
    try {
      await lectureApi.permanentDelete(lectureToPermanentlyDelete._id)
      setLectureToPermanentlyDelete(null)
      notifySuccess('Đã xóa vĩnh viễn bài giảng khỏi hệ thống')
      void load()
    } catch {
      notifyError('Không thể xóa vĩnh viễn bài giảng')
    }
  }

  // Thao tác Khôi phục bài giảng về trạng thái hoạt động bình thường
  const handleRestoreLecture = async (lectureId: string) => {
    try {
      await lectureApi.restore(lectureId)
      notifySuccess('Đã khôi phục bài giảng về Thư viện thành công')
      void load()
    } catch {
      notifyError('Không thể khôi phục bài giảng')
    }
  }

  // Tiêu đề thư mục: click tên hoặc "Đổi tên" để sửa tại chỗ (UC024)
  const renderFolderHeading = (folder: Folder, count: number) => (
    <div className='flex items-baseline justify-between pb-2'>
      <div className='flex min-w-0 items-center gap-3'>
        <h2 className='flex items-center gap-2 text-2xl font-medium text-emerald-950 font-display'>
          <span>📁</span>
          {renamingId === `folder:${folder._id}` ? (
            <InlineRename
              value={folder.name}
              onInvalid={() => notifyError('Tên thư mục không được để trống')}
              onDone={(next) =>
                void handleRename(
                  { type: 'folder', id: folder._id, current: folder.name },
                  next
                )
              }
            />
          ) : (
            <span
              className='cursor-text'
              title='Click để đổi tên thư mục'
              onClick={() => setRenamingId(`folder:${folder._id}`)}
            >
              {folder.name}
            </span>
          )}
        </h2>
        <span className='border border-stone-300 bg-stone-100 px-2 py-0.5 font-mono text-xs font-semibold text-stone-600'>
          {count} bài giảng
        </span>
      </div>
      <div className='flex gap-2 font-sans text-xs font-semibold'>
        <button
          type='button'
          onClick={() => setRenamingId(`folder:${folder._id}`)}
          className='border border-stone-300 bg-white px-2.5 py-1 text-stone-600 transition hover:border-stone-400 hover:text-emerald-950'
        >
          Đổi tên
        </button>
        <button
          type='button'
          onClick={() => setFolderToDelete(folder)}
          className='border border-stone-300 bg-white px-2.5 py-1 text-red-700 transition hover:border-red-300 hover:bg-red-50'
        >
          Xóa
        </button>
      </div>
    </div>
  )

  const chipClass = (active: boolean, dropKey: string) =>
    `flex shrink-0 items-center gap-2 border px-4 py-2 font-sans text-xs font-semibold transition ${
      dropTargetId === dropKey
        ? 'border-orange-700 bg-orange-50 text-orange-800'
        : active
          ? 'border-emerald-950 bg-stone-200/80 font-bold text-emerald-950'
          : 'border-stone-300 bg-white text-stone-600 hover:border-stone-400 hover:text-emerald-950'
    }`

  // Hàm render card bài giảng
  const renderLectureCard = (lecture: LectureSummary) => (
    <article
      key={lecture._id}
      draggable={activeViewMode !== 'trash' && renamingId !== lecture._id}
      onDragStart={(e) => {
        e.dataTransfer.setData(LECTURE_DRAG_TYPE, lecture._id)
        e.dataTransfer.effectAllowed = 'move'
      }}
      onContextMenu={(e) => handleContextMenu(e, lecture)}
      onClick={() => {
        if (activeViewMode === 'trash') {
          void handleRestoreLecture(lecture._id)
        } else {
          handleOpen(lecture)
        }
      }}
      className='group relative flex min-w-0 cursor-pointer flex-col justify-between border border-stone-300 bg-white p-5 transition hover:border-emerald-950 hover:shadow-md'
    >
      {/* Khung thumbnail bài giảng tỷ lệ 16:9 sắc nét */}
      <div className='relative aspect-video w-full overflow-hidden rounded-xs border border-stone-200 bg-stone-100 shadow-2xs'>
        {/* Kết xuất trực quan Slide đầu tiên của bài giảng */}
        <div className='h-full w-full transition-transform duration-300 group-hover:scale-[1.02]'>
          <SlidePreview
            slide={lecture.previewSlide}
            lectureTitle={lecture.title}
            lectureTheme={lecture.theme}
          />
        </div>

        {/* Lớp overlay chứa Badge trạng thái (góc trái) & Nút Kebab ba chấm (góc phải) */}
        <div className='absolute right-0 top-0 flex items-center p-2.5 pointer-events-none'>
          {/* Nút menu ba chấm (...) rõ ràng ở góc thẻ bài giảng để nhấp chuột trái */}
          <button
            type='button'
            aria-label='Tùy chọn thao tác bài giảng'
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(e) => handleKebabMenuClick(e, lecture)}
            className='pointer-events-auto flex h-7 w-7 items-center justify-center rounded-xs border border-stone-300 bg-white/95 text-stone-700 shadow-2xs backdrop-blur-xs transition hover:border-emerald-950 hover:bg-emerald-950 hover:text-white active:scale-95'
            title='Tùy chọn thao tác (Đổi tên, Nhân bản, Di chuyển, Xóa...)'
          >
            <MoreVertical size={15} />
          </button>
        </div>
      </div>

      <div className='mt-2'>
        {/* Badge góc trái */}
        {activeViewMode === 'trash' ? (
          <span className='rounded-xs border border-red-300 bg-red-50/95 px-2 py-0.5 font-mono text-[10px] font-bold text-red-700 shadow-2xs backdrop-blur-xs'>
            ⏳ Còn {getDaysRemaining(lecture.deletedAt)} ngày
          </span>
        ) : (
          <span className='rounded-xs border border-stone-300 bg-white/90 px-2 py-0.5 font-mono text-[10px] font-bold tracking-wider text-stone-700 uppercase shadow-2xs backdrop-blur-xs'>
            {lecture.slideCount} SLIDES
          </span>
        )}
      </div>
      {/* Tiêu đề bài giảng & Metadata bên dưới */}
      <div className='flex items-start justify-between gap-3 pt-3.5'>
        <div className='min-w-0 flex-1'>
          {renamingId === lecture._id ? (
            <InlineRename
              value={lecture.title}
              onInvalid={() => notifyError('Tên bài giảng không được để trống')}
              className='text-xl font-display text-emerald-950'
              onDone={(next) =>
                void handleRename(
                  { type: 'lecture', id: lecture._id, current: lecture.title },
                  next
                )
              }
            />
          ) : (
            <h3
              className='truncate text-xl font-medium text-emerald-950 font-display transition group-hover:text-orange-800'
              title={lecture.title}
              onClick={(e) => {
                if (activeViewMode === 'trash') return
                e.stopPropagation()
                setRenamingId(lecture._id)
              }}
            >
              {lecture.title}
            </h3>
          )}
          <div className='mt-1 flex items-center gap-2 font-sans text-xs text-stone-500'>
            {activeViewMode === 'trash' ? (
              <span className='text-stone-500'>
                Tự động xóa vĩnh viễn sau {getDaysRemaining(lecture.deletedAt)}{' '}
                ngày
              </span>
            ) : (
              <span>
                {new Date(
                  lecture.createdAt || lecture.updatedAt
                ).toLocaleDateString('vi-VN')}
              </span>
            )}
          </div>
        </div>
      </div>
    </article>
  )

  return (
    <div className='px-4 py-10 sm:px-12'>
      {/* Tiêu đề trang phong cách xuất bản cổ điển */}
      <div className='mb-9'>
        <span className='font-sans text-xs font-bold tracking-widest text-orange-700 uppercase'>
          {activeViewMode === 'trash'
            ? 'RECYCLE BIN • 30-DAY RETENTION'
            : 'YOUR LIBRARY'}
        </span>
        <h1 className='mt-2 text-6xl font-medium leading-none tracking-tighter text-emerald-950 font-display'>
          {activeViewMode === 'trash' ? 'Thùng rác bài giảng' : 'Bài giảng'}
        </h1>
        <p className='mt-3 font-sans text-sm text-stone-500'>
          {activeViewMode === 'trash'
            ? 'Các bài giảng bị xóa sẽ được lưu giữ và đếm ngược 30 ngày trước khi hệ thống tự động xóa vĩnh viễn. Bạn có thể khôi phục lại bất cứ lúc nào.'
            : 'Một nơi cho những ý tưởng đáng được dạy.'}
        </p>
      </div>

      {activeViewMode !== 'trash' && <SharedLectures />}
      {/* DANH SÁCH THƯ MỤC THEO DẠNG DANH SÁCH HÌNH CHỮ NHẬT XẾP NGANG TRÊN CÙNG */}
      {activeViewMode !== 'trash' && (
        <div className='mb-7'>
          <div className='flex items-center gap-2 overflow-x-auto pb-2 scrollbar-none'>
            {/* Thẻ Tất cả */}
            <button
              type='button'
              onClick={() => setSelectedFolderId('')}
              className={`flex shrink-0 items-center gap-2 border px-4 py-2 font-sans text-xs font-semibold transition ${
                selectedFolderId === '' || selectedFolderId === null
                  ? 'border-emerald-950 bg-stone-200/80 font-bold text-emerald-950'
                  : 'border-stone-300 bg-white text-stone-600 hover:border-stone-400 hover:text-emerald-950'
              }`}
            >
              <span>📂 Tất cả bài giảng</span>
              <span className='border border-stone-300 bg-stone-100 px-1.5 py-0.2 font-mono text-[10px]'>
                {counts.total}
              </span>
            </button>

            {/* Thẻ Chưa phân loại */}
            <button
              type='button'
              onClick={() => setSelectedFolderId('unorganized')}
              {...dropProps(null)}
              className={chipClass(
                selectedFolderId === 'unorganized',
                'unorganized'
              )}
            >
              <span>📄 Chưa phân loại</span>
              <span className='border border-stone-300 bg-stone-100 px-1.5 py-0.2 font-mono text-[10px]'>
                {counts.unorganized}
              </span>
            </button>

            {/* Các thẻ thư mục người dùng tạo */}
            {folders.map((folder) => {
              const count = counts.folders[folder._id] || 0
              return (
                <button
                  key={folder._id}
                  type='button'
                  onClick={() => setSelectedFolderId(folder._id)}
                  {...dropProps(folder._id)}
                  className={chipClass(
                    selectedFolderId === folder._id,
                    folder._id
                  )}
                  title='Thả bài giảng vào đây để di chuyển'
                >
                  <span>📁 {folder.name}</span>
                  <span className='border border-stone-300 bg-stone-100 px-1.5 py-0.2 font-mono text-[10px]'>
                    {count}
                  </span>
                </button>
              )
            })}

            {/* Nút Tạo thư mục mới hình chữ nhật */}
            <button
              type='button'
              onClick={openCreateFolderModal}
              className='flex shrink-0 items-center gap-1.5 border border-dashed border-orange-700 bg-orange-50/40 px-3.5 py-2 font-sans text-xs font-bold text-orange-700 transition hover:bg-orange-100'
            >
              <span>+ Thư mục mới</span>
            </button>
          </div>
        </div>
      )}

      {/* THANH BỘ LỌC & TÌM KIẾM BÊN TRÊN LIST */}
      {activeViewMode !== 'trash' && (
        <div className='mb-7 grid gap-3 sm:grid-cols-[1fr_160px]'>
          <div className='relative'>
            <input
              type='text'
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder='Tìm kiếm bài giảng...'
              className='w-full border border-stone-300 bg-white p-3 font-sans text-xs outline-orange-700'
            />
          </div>

          <select
            aria-label='Sắp xếp bài giảng'
            value={sortOption}
            onChange={(e) => setSortOption(e.target.value as SortOption)}
            className='border border-stone-300 bg-stone-50 p-3 font-sans text-xs text-stone-700 outline-orange-700'
          >
            {Object.entries(SORT_OPTIONS).map(([key, option]) => (
              <option key={key} value={key}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* NỘI DUNG DANH SÁCH BÀI GIẢNG / THÙNG RÁC */}
      {isLoading ? (
        <p
          role='status'
          className='py-12 text-center font-sans text-sm text-stone-500'
        >
          Đang tải bài giảng...
        </p>
      ) : loadError ? (
        <div
          role='alert'
          className='border border-red-200 bg-red-50 p-8 text-center font-sans text-sm text-red-800'
        >
          <p>Không tải được dữ liệu từ máy chủ.</p>
          <button
            type='button'
            onClick={() => void load()}
            className='mt-3 underline'
          >
            Thử lại
          </button>
        </div>
      ) : activeViewMode === 'trash' ? (
        <div>
          {lectures.length > 0 ? (
            <div className='grid gap-6 sm:grid-cols-2 lg:grid-cols-3'>
              {lectures.map(renderLectureCard)}
            </div>
          ) : (
            <div className='border border-dashed border-stone-400 p-16 text-center'>
              <h3 className='text-3xl font-medium text-emerald-950 font-display'>
                Thùng rác trống
              </h3>
              <p className='my-3 font-sans text-sm text-stone-500'>
                Không có bài giảng nào trong thùng rác.
              </p>
            </div>
          )}
        </div>
      ) : (
        <div>
          {search.trim() && lectures.length === 0 ? (
            <div className='border border-dashed border-stone-400 p-16 text-center font-sans text-sm text-stone-500'>
              Không tìm thấy kết quả nào
            </div>
          ) : null}

          {/* TRƯỜNG HỢP 1: ĐANG LỌC THEO MỘT THƯ MỤC CỤ THỂ */}
          {!(search.trim() && lectures.length === 0) &&
            selectedFolderId &&
            selectedFolderId !== 'unorganized' &&
            (() => {
              const currentFolder = folders.find(
                (f) => f._id === selectedFolderId
              )
              const folderLectures = lectures.filter(
                (l) => l.folderId === selectedFolderId
              )
              return (
                <section className='mb-12'>
                  {currentFolder && renderFolderHeading(currentFolder, total)}

                  {/* Đường kẻ ngang */}
                  <div className='h-[1.5px] w-full bg-stone-300 mb-6'></div>

                  {/* Danh sách bài giảng thuộc thư mục */}
                  {folderLectures.length > 0 ? (
                    <div className='grid gap-6 sm:grid-cols-2 lg:grid-cols-3'>
                      {folderLectures.map(renderLectureCard)}
                    </div>
                  ) : (
                    <div className='border border-dashed border-stone-300 bg-stone-50/50 p-10 text-center'>
                      <p className='text-xs text-stone-500'>
                        Thư mục này hiện chưa có bài giảng nào. Nhấn chuột phải
                        vào bất kỳ bài giảng nào và chọn{' '}
                        <strong>"Di chuyển tới..."</strong> hoặc kéo thả bài
                        giảng vào thư mục để thêm vào đây.
                      </p>
                    </div>
                  )}
                </section>
              )
            })()}

          {/* TRƯỜNG HỢP 2: ĐANG CHỌN XEM "CHƯA PHÂN LOẠI" */}
          {!(search.trim() && lectures.length === 0) &&
            selectedFolderId === 'unorganized' &&
            (() => {
              const unorganizedLectures = lectures.filter((l) => !l.folderId)
              return (
                <section className='mb-12'>
                  <div className='flex items-baseline justify-between pb-2'>
                    <div className='flex items-center gap-3'>
                      <h2 className='text-2xl font-medium text-emerald-950 font-display flex items-center gap-2'>
                        <span>📄</span>
                        <span>Bài giảng chưa phân loại</span>
                      </h2>
                      <span className='border border-stone-300 bg-stone-100 px-2 py-0.5 font-mono text-xs font-semibold text-stone-600'>
                        {unorganizedLectures.length} bài giảng
                      </span>
                    </div>
                  </div>

                  {/* Đường kẻ ngang */}
                  <div className='h-[1.5px] w-full bg-stone-300 mb-6'></div>

                  {/* Danh sách bài giảng */}
                  {unorganizedLectures.length > 0 ? (
                    <div className='grid gap-6 sm:grid-cols-2 lg:grid-cols-3'>
                      {unorganizedLectures.map(renderLectureCard)}
                    </div>
                  ) : (
                    <div className='border border-dashed border-stone-300 bg-stone-50/50 p-10 text-center'>
                      <p className='text-xs text-stone-500'>
                        Không có bài giảng nào chưa phân loại. Tất cả bài giảng
                        đã được xếp vào các thư mục.
                      </p>
                    </div>
                  )}
                </section>
              )
            })()}

          {/* TRƯỜNG HỢP 3: XEM TẤT CẢ (selectedFolderId === null || '') -> HIỂN THỊ TỪNG THƯ MỤC LÀ TITLE, KẺ NGANG RA, BÊN DƯỚI LÀ BÀI GIẢNG THUỘC TỆP ĐÓ */}
          {!(search.trim() && lectures.length === 0) &&
            (selectedFolderId === null || selectedFolderId === '') &&
            (() => {
              const unorganizedLectures = lectures.filter((l) => !l.folderId)
              const totalLectures = lectures.length

              if (totalLectures === 0 && folders.length === 0) {
                return (
                  <div className='border border-dashed border-stone-400 p-16 text-center'>
                    <h3 className='text-3xl font-medium text-emerald-950 font-display'>
                      Thư viện còn trống
                    </h3>
                    <p className='my-3 font-sans text-sm text-stone-500'>
                      Bắt đầu bằng cách mô tả nội dung để AI tạo bài giảng.
                    </p>
                    {openCreateLecture && (
                      <button
                        type='button'
                        onClick={openCreateLecture}
                        className='mt-2 bg-orange-700 px-5 py-3 font-sans text-xs font-bold uppercase tracking-wider text-white hover:bg-orange-800'
                      >
                        Tạo bài giảng đầu tiên của bạn
                      </button>
                    )}
                  </div>
                )
              }

              return (
                <div className='space-y-12'>
                  {/* 1. HIỂN THỊ CÁC THƯ MỤC CÓ SẴN */}
                  {folders.map((folder) => {
                    const folderLectures = lectures.filter(
                      (l) => l.folderId === folder._id
                    )
                    // Nếu đang tìm kiếm và thư mục này không có kết quả khớp, ẩn đi
                    if (search && folderLectures.length === 0) return null

                    return (
                      <section key={folder._id}>
                        {renderFolderHeading(
                          folder,
                          search
                            ? folderLectures.length
                            : counts.folders[folder._id] || 0
                        )}

                        {/* Đường kẻ ngang */}
                        <div className='h-[1.5px] w-full bg-stone-300 mb-6'></div>

                        {/* Danh sách bài giảng thuộc thư mục này */}
                        {folderLectures.length > 0 ? (
                          <div className='grid gap-6 sm:grid-cols-2 lg:grid-cols-3'>
                            {folderLectures.map(renderLectureCard)}
                          </div>
                        ) : (
                          <div className='border border-dashed border-stone-300 bg-stone-50/50 p-8 text-center'>
                            <p className='text-xs text-stone-500'>
                              Thư mục <strong>"{folder.name}"</strong> chưa có
                              bài giảng nào. Nhấn chuột phải vào bài giảng bất
                              kỳ và chọn <strong>"Di chuyển tới..."</strong>{' '}
                              hoặc kéo thả bài giảng vào để đưa vào đây.
                            </p>
                          </div>
                        )}
                      </section>
                    )
                  })}

                  {/* 2. HIỂN THỊ PHẦN "CHƯA PHÂN LOẠI" NẾU CÓ BÀI GIẢNG HOẶC KHI CÓ THƯ MỤC */}
                  {(unorganizedLectures.length > 0 || folders.length > 0) &&
                    (!search || unorganizedLectures.length > 0) && (
                      <section>
                        {/* Tiêu đề Chưa phân loại */}
                        <div className='flex items-baseline justify-between pb-2'>
                          <div className='flex items-center gap-3'>
                            <h2 className='text-2xl font-medium text-emerald-950 font-display flex items-center gap-2'>
                              <span>📄</span>
                              <span>
                                {folders.length > 0
                                  ? 'Bài giảng chưa phân loại'
                                  : 'Tất cả bài giảng'}
                              </span>
                            </h2>
                            <span className='border border-stone-300 bg-stone-100 px-2 py-0.5 font-mono text-xs font-semibold text-stone-600'>
                              {unorganizedLectures.length} bài giảng
                            </span>
                          </div>
                        </div>

                        {/* Đường kẻ ngang */}
                        <div className='h-[1.5px] w-full bg-stone-300 mb-6'></div>

                        {/* Danh sách bài giảng */}
                        {unorganizedLectures.length > 0 ? (
                          <div className='grid gap-6 sm:grid-cols-2 lg:grid-cols-3'>
                            {unorganizedLectures.map(renderLectureCard)}
                          </div>
                        ) : (
                          <div className='border border-dashed border-stone-300 bg-stone-50/50 p-8 text-center'>
                            <p className='text-xs text-stone-500'>
                              Tất cả bài giảng đã được xếp vào các thư mục.
                            </p>
                          </div>
                        )}
                      </section>
                    )}
                </div>
              )
            })()}
        </div>
      )}

      {/* MENU CHUỘT PHẢI & KEBAB MENU (CUSTOM CONTEXT MENU) */}
      {activeViewMode === 'library' &&
        !isLoading &&
        !loadError &&
        total > 0 && (
          <Pagination
            page={page}
            total={total}
            limit={24}
            onPageChange={setPage}
            itemName='bài giảng'
          />
        )}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          style={{
            top: Math.max(
              10,
              Math.min(contextMenu.y, window.innerHeight - 280)
            ),
            left: Math.max(10, Math.min(contextMenu.x, window.innerWidth - 240))
          }}
          className='fixed z-50 w-56 border border-stone-300 bg-white p-1.5 shadow-2xl font-sans text-xs text-stone-800'
        >
          <div className='border-b border-stone-200 px-3 py-2 font-bold text-emerald-950 truncate'>
            {contextMenu.lecture.title}
          </div>

          {activeViewMode === 'trash' ? (
            <div className='p-1'>
              <div className='px-3 py-1.5 text-[11px] text-stone-500 border-b border-stone-100'>
                ⏳ Còn {getDaysRemaining(contextMenu.lecture.deletedAt)} ngày tự
                động xóa
              </div>
              <button
                type='button'
                onClick={() => {
                  void handleRestoreLecture(contextMenu.lecture._id)
                  setContextMenu(null)
                }}
                className='mt-1 flex w-full items-center gap-2 px-3 py-2 text-left font-bold text-emerald-800 hover:bg-emerald-50 transition'
              >
                <span>♻️</span>
                <span>Khôi phục bài giảng</span>
              </button>
              <button
                type='button'
                onClick={() => {
                  setLectureToPermanentlyDelete(contextMenu.lecture)
                  setContextMenu(null)
                }}
                className='mt-0.5 flex w-full items-center gap-2 px-3 py-2 text-left font-bold text-red-700 hover:bg-red-50 transition'
              >
                <span>🗑️</span>
                <span>Xóa vĩnh viễn</span>
              </button>
            </div>
          ) : (
            <div className='space-y-0.5 py-1'>
              {/* 1. Mở chỉnh sửa */}
              <button
                type='button'
                onClick={() => {
                  handleOpen(contextMenu.lecture)
                  setContextMenu(null)
                }}
                className='flex w-full items-center gap-2 px-3 py-2 text-left font-medium hover:bg-stone-100 hover:text-emerald-950 transition'
              >
                <span>✏️</span>
                <span>Mở chỉnh sửa</span>
              </button>

              {/* 2. Trình chiếu */}
              <button
                type='button'
                onClick={() => {
                  handlePresent(contextMenu.lecture)
                  setContextMenu(null)
                }}
                className='flex w-full items-center gap-2 px-3 py-2 text-left font-medium hover:bg-stone-100 hover:text-emerald-950 transition'
              >
                <span>🖥️</span>
                <span>Trình chiếu bài giảng</span>
              </button>

              {/* Xuất bài giảng (Modal chọn xuất đơn PNG hoặc toàn bộ PDF) */}
              <button
                type='button'
                onClick={() => {
                  setLectureToExport(contextMenu.lecture)
                  setContextMenu(null)
                }}
                className='flex w-full items-center gap-2 px-3 py-2 text-left font-medium hover:bg-stone-100 hover:text-emerald-950 transition'
              >
                <span>📤</span>
                <span>Xuất bài giảng...</span>
              </button>

              {/* 3. Chuyển vào thư mục */}
              <button
                type='button'
                onClick={() => {
                  setMovingLecture(contextMenu.lecture)
                  setTargetFolderId(contextMenu.lecture.folderId || '')
                  setContextMenu(null)
                }}
                className='flex w-full items-center gap-2 px-3 py-2 text-left font-medium hover:bg-stone-100 hover:text-emerald-950 transition'
              >
                <span>📁</span>
                <span>Di chuyển tới...</span>
              </button>

              {/* 4. Nhân bản */}
              <button
                type='button'
                onClick={() => {
                  void handleDuplicateLecture(contextMenu.lecture._id)
                  setContextMenu(null)
                }}
                className='flex w-full items-center gap-2 px-3 py-2 text-left font-medium hover:bg-stone-100 hover:text-emerald-950 transition'
              >
                <span>📋</span>
                <span>Nhân bản</span>
              </button>

              {/* 5. Đổi tên bài giảng */}
              <button
                type='button'
                onClick={() => {
                  setRenamingId(contextMenu.lecture._id)
                  setContextMenu(null)
                }}
                className='flex w-full items-center gap-2 px-3 py-2 text-left font-medium hover:bg-stone-100 hover:text-emerald-950 transition'
              >
                <span>🏷️</span>
                <span>Đổi tên</span>
              </button>

              {/* 6. Chuyển vào thùng rác (Soft Delete) */}
              <div className='border-t border-stone-200 pt-1'>
                <button
                  type='button'
                  onClick={() => {
                    setLectureToDelete(contextMenu.lecture._id)
                    setContextMenu(null)
                  }}
                  className='flex w-full items-center gap-2 px-3 py-2 text-left font-medium text-orange-800 hover:bg-orange-50 transition'
                >
                  <span>🗑️</span>
                  <span>Xóa</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* MODAL TẠO & ĐỔI TÊN THƯ MỤC */}
      <Modal
        open={isFolderModalOpen}
        onClose={() => setIsFolderModalOpen(false)}
        title='Tạo thư mục mới'
      >
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void handleSaveFolder()
          }}
          className='space-y-4 font-sans'
        >
          <div>
            <label
              htmlFor='folder-name-input'
              className='block text-xs font-bold text-stone-700 uppercase tracking-wider'
            >
              Tên thư mục
            </label>
            <input
              id='folder-name-input'
              className='mt-2 w-full border border-stone-300 bg-white p-3 text-xs outline-orange-700'
              placeholder='Nhập tên thư mục...'
              value={folderNameInput}
              onChange={(e) => setFolderNameInput(e.target.value)}
              autoFocus
            />
          </div>

          {folderError && (
            <div className='text-xs font-semibold text-red-700'>
              ❌ {folderError}
            </div>
          )}

          <div className='mt-6 flex items-center justify-end gap-2 pt-2'>
            <div className='flex gap-2'>
              <button
                type='button'
                className='border border-stone-400 px-4 py-2.5 text-xs font-semibold hover:bg-stone-100'
                onClick={() => setIsFolderModalOpen(false)}
                disabled={isFolderSubmitting}
              >
                Hủy bỏ
              </button>
              <button
                type='submit'
                className='bg-orange-700 px-4 py-2.5 text-xs font-bold text-white hover:bg-orange-800 disabled:opacity-50'
                disabled={isFolderSubmitting}
              >
                {isFolderSubmitting ? 'Đang lưu...' : 'Lưu'}
              </button>
            </div>
          </div>
        </form>
      </Modal>

      {/* MODAL CHUYỂN BÀI GIẢNG VÀO THƯ MỤC */}
      <Modal
        open={Boolean(movingLecture)}
        onClose={() => setMovingLecture(null)}
        title='Di chuyển bài giảng'
      >
        <div className='space-y-4 font-sans'>
          <p className='text-xs text-stone-600'>
            Chọn thư mục bạn muốn chuyển bài giảng{' '}
            <strong className='text-emerald-950'>{movingLecture?.title}</strong>{' '}
            vào:
          </p>

          <div className='space-y-1.5 max-h-56 overflow-y-auto pr-1'>
            {/* Thư mục gốc / Không phân loại */}
            <button
              type='button'
              onClick={() => setTargetFolderId('')}
              className={`flex w-full items-center justify-between border p-3 text-xs font-semibold transition ${
                targetFolderId === ''
                  ? 'border-emerald-950 bg-stone-200/80 font-bold text-emerald-950'
                  : 'border-stone-300 bg-white text-stone-700 hover:bg-stone-50'
              }`}
            >
              <span>📄 Không thuộc thư mục nào (Gốc)</span>
              {targetFolderId === '' && <span>✓</span>}
            </button>

            {folders.map((folder) => (
              <button
                key={folder._id}
                type='button'
                onClick={() => setTargetFolderId(folder._id)}
                className={`flex w-full items-center justify-between border p-3 text-xs font-semibold transition ${
                  targetFolderId === folder._id
                    ? 'border-emerald-950 bg-stone-200/80 font-bold text-emerald-950'
                    : 'border-stone-300 bg-white text-stone-700 hover:bg-stone-50'
                }`}
              >
                <span>📁 {folder.name}</span>
                {targetFolderId === folder._id && <span>✓</span>}
              </button>
            ))}
          </div>

          <div className='mt-6 flex justify-end gap-2 pt-3 border-t border-stone-200'>
            <button
              type='button'
              className='border border-stone-400 px-4 py-2.5 text-xs font-semibold hover:bg-stone-100'
              onClick={() => setMovingLecture(null)}
            >
              Hủy
            </button>
            <button
              type='button'
              onClick={() => void handleMoveLectureToFolder()}
              className='bg-orange-700 px-4 py-2.5 text-xs font-bold text-white hover:bg-orange-800'
            >
              Xác nhận chuyển
            </button>
          </div>
        </div>
      </Modal>

      {/* DIALOG XÁC NHẬN CHUYỂN VÀO THÙNG RÁC (SOFT DELETE - ĐẾM NGƯỢC 30 NGÀY) */}
      <ConfirmDialog
        open={Boolean(lectureToDelete)}
        message='Bạn có chắc chắn muốn xóa?'
        onConfirm={handleConfirmDeleteLecture}
        onCancel={() => setLectureToDelete(null)}
      />

      {/* DIALOG XÁC NHẬN XÓA VĨNH VIỄN BÀI GIẢNG KHỎI THÙNG RÁC */}
      <ConfirmDialog
        open={Boolean(lectureToPermanentlyDelete)}
        title='Xác nhận xóa vĩnh viễn bài giảng'
        message={`Bạn có chắc chắn muốn xóa vĩnh viễn bài giảng "${lectureToPermanentlyDelete?.title}" không? Toàn bộ slide và dữ liệu liên quan sẽ bị xóa hoàn toàn khỏi cơ sở dữ liệu và KHÔNG THỂ khôi phục lại.`}
        confirmLabel='Xóa vĩnh viễn'
        cancelLabel='Hủy'
        onConfirm={handleConfirmPermanentDeleteLecture}
        onCancel={() => setLectureToPermanentlyDelete(null)}
      />

      {/* DIALOG XÁC NHẬN XÓA THƯ MỤC */}
      <ConfirmDialog
        open={Boolean(folderToDelete)}
        title='Xác nhận xóa thư mục'
        message={`Bạn có chắc chắn muốn xóa thư mục "${folderToDelete?.name}" không? Các bài giảng bên trong sẽ trở về trạng thái chưa phân loại.`}
        confirmLabel='Xóa thư mục'
        cancelLabel='Hủy'
        onConfirm={handleConfirmDeleteFolder}
        onCancel={() => setFolderToDelete(null)}
      />

      {/* MODAL XUẤT BẢN BÀI GIẢNG */}
      <ExportModal
        open={Boolean(lectureToExport)}
        lecture={lectureToExport}
        onClose={() => setLectureToExport(null)}
        onSuccess={(msg) => notifySuccess(msg)}
        onError={(msg) => notifyError(msg)}
      />
    </div>
  )
}
