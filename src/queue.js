// Очередь сообщений владельца во время хода: объединение элементов очереди в одно сообщение.
// item = { id, text, images, ts }; images — массив data-URL.
export const QUEUE_LIMIT = 20

export function itemContent(item) {
  const text = typeof item?.text === 'string' ? item.text : ''
  const images = Array.isArray(item?.images) ? item.images : []
  return images.length > 0 ? [{ type: 'text', text }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))] : text
}

// Тексты через пустую строку; если у кого-то есть картинки — content-массив (текст + все картинки), иначе строка.
export function combineQueued(items) {
  const list = Array.isArray(items) ? items : []
  const text = list.map((x) => (typeof x?.text === 'string' ? x.text : '')).filter((s) => s !== '').join('\n\n')
  const urls = list.flatMap((x) => (Array.isArray(x?.images) ? x.images : []))
  return urls.length > 0 ? [{ type: 'text', text }, ...urls.map((url) => ({ type: 'image_url', image_url: { url } }))] : text
}
