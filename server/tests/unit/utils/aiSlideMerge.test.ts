import {
  extractRequestedHintLabel,
  isShortHintAdditionRequest,
  preserveSlideComponents,
  mergeShortHintIntoSlide
} from '@/utils/aiSlideMerge'

describe('aiSlideMerge', () => {
  const exactRequest =
    'Chỉ bổ sung một gợi ý ngắn vào slide hiện tại. Thêm nhãn ‘V1’ ngay trước gợi ý. Giữ nguyên đề bài, mọi câu chữ có sẵn và tất cả slide khác.'

  it('nhận diện yêu cầu bổ sung tối thiểu và trích xuất đúng nhãn V1', () => {
    expect(isShortHintAdditionRequest(exactRequest)).toBe(true)
    expect(extractRequestedHintLabel(exactRequest)).toBe('V1')
  })

  it('cưỡng chế nhãn V1 và giữ nguyên toàn bộ câu chữ có sẵn', () => {
    const originalSlide = {
      id: 'slide-exercise',
      title: 'Bài tập đọc hiểu',
      subtitle: 'Làm việc cá nhân',
      bullets: ['Chọn một quyển sách', 'Ghi lại ba ý chính'],
      contentItems: [
        {
          title: 'Nhiệm vụ',
          description: 'Hãy chọn một quyển sách em yêu thích.'
        }
      ],
      components: [
        {
          id: 'title-slide-exercise',
          type: 'title',
          content: 'Bài tập đọc hiểu'
        },
        {
          id: 'body-slide-exercise',
          type: 'text',
          content: 'Hãy chọn một quyển sách em yêu thích.'
        },
        {
          id: 'sub-slide-exercise',
          type: 'subtitle',
          content: 'Làm việc cá nhân'
        }
      ]
    }
    const proposedByAi = {
      title: 'Bài tập đọc',
      subtitle: 'Gợi ý: Tìm từ khóa mô tả chủ đề trước khi chọn sách.',
      bullets: ['Chọn quyển sách', 'Ghi ba ý chính'],
      contentItems: [
        {
          title: 'Nhiệm vụ',
          description: 'Hãy chọn quyển sách em thích.'
        }
      ]
    }

    const result = mergeShortHintIntoSlide(originalSlide, proposedByAi, 'V1')

    expect(result.title).toBe(originalSlide.title)
    expect(result.bullets).toEqual(originalSlide.bullets)
    expect(result.contentItems).toEqual(originalSlide.contentItems)
    expect(result.subtitle).toBe(
      'Làm việc cá nhân\nV1: Gợi ý: Tìm từ khóa mô tả chủ đề trước khi chọn sách.'
    )
    expect(result.components).toEqual([
      originalSlide.components[0],
      originalSlide.components[1],
      {
        ...originalSlide.components[2],
        content:
          'Làm việc cá nhân\nV1: Gợi ý: Tìm từ khóa mô tả chủ đề trước khi chọn sách.'
      }
    ])
    expect(JSON.stringify(result)).toContain('một quyển sách')
    expect(JSON.stringify(result)).not.toContain('Chọn quyển sách')
  })

  it('không lặp nhãn khi AI đã tự trả về V1', () => {
    const result = mergeShortHintIntoSlide(
      {
        id: 'slide-1',
        title: 'Bài tập',
        bullets: [],
        components: []
      },
      {
        subtitle: 'V1: Gợi ý: Đọc kỹ dữ kiện trước khi trả lời.'
      },
      'V1'
    )

    expect(result.subtitle).toBe('V1: Gợi ý: Đọc kỹ dữ kiện trước khi trả lời.')
    expect((String(result.subtitle).match(/V1/g) || []).length).toBe(1)
  })

  it('không sửa footer hoặc khối nội dung cũ khi slide chưa có subtitle', () => {
    const originalComponents = [
      {
        id: 'body-slide-1',
        type: 'text',
        content: 'Hãy chọn một quyển sách.'
      },
      {
        id: 'footer-slide-1',
        type: 'text',
        content: 'Trang 1'
      }
    ]

    const result = mergeShortHintIntoSlide(
      {
        id: 'slide-1',
        title: 'Bài tập',
        bullets: [],
        components: originalComponents
      },
      { subtitle: 'Gợi ý: Đọc kỹ yêu cầu trước khi trả lời.' },
      'V1'
    )

    expect(result.components).toEqual([
      ...originalComponents,
      expect.objectContaining({
        id: 'ai-hint-slide-1',
        content: 'V1: Gợi ý: Đọc kỹ yêu cầu trước khi trả lời.'
      })
    ])
  })
})

describe('preserveSlideComponents', () => {
  it('keeps rich text formatting of unchanged text without sharing mutable objects', () => {
    const original = {
      id: 'title-s',
      type: 'title',
      content: 'Original text',
      textFormats: [
        { start: 0, end: 8, style: { fontWeight: 'bold', color: '#10b981' } }
      ]
    }
    const result = preserveSlideComponents({ components: [original] }, [
      { id: 'title-s', type: 'title', content: 'Original text' }
    ]) as Record<string, unknown>[]
    expect(result[0].textFormats).toEqual(original.textFormats)
    expect(result[0].textFormats).not.toBe(original.textFormats)
  })
  it('retains images, user shapes, custom text and geometry while updating generated text', () => {
    const image = {
      id: 'image-1',
      type: 'image',
      content: '/image.png',
      x: 55,
      y: 40,
      width: 35,
      height: 40,
      rotation: 10
    }
    const shape = { id: 'shape-1', type: 'shape', x: 10, fillColor: '#123456' }
    const text = { id: 'comp-user', type: 'text', content: 'User note' }
    const original = {
      components: [
        image,
        shape,
        text,
        {
          id: 'title-slide-1',
          type: 'title',
          content: 'Old',
          x: 12,
          color: '#abcdef',
          fontSize: 32
        }
      ]
    }
    const result = preserveSlideComponents(original, [
      {
        id: 'title-slide-1',
        type: 'title',
        content: 'New',
        x: 0,
        color: '#000000'
      }
    ])
    expect(result).toEqual([
      expect.objectContaining({
        content: 'New',
        x: 12,
        color: '#abcdef',
        fontSize: 32
      }),
      image,
      shape,
      text
    ])
    expect(original.components[3].content).toBe('Old')
  })
  it('does not duplicate preserved objects', () => {
    const image = { id: 'image-1', type: 'image', content: '/image.png' }
    expect(
      preserveSlideComponents({ components: [image] }, [image])
    ).toHaveLength(1)
  })
})
