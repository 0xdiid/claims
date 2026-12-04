const API = 'https://api.notion.com/v1'
// Nested blocks deeper than this are left out, so one page can't fan out into thousands of requests.
const MAX_DEPTH = 3

type RichText = { plain_text: string }[]
type Block = {
  id: string
  type: string
  has_children: boolean
  [type: string]: unknown
}

const plain = (rt?: RichText) => (rt ?? []).map((t) => t.plain_text).join('')

// Notion ids appear with or without dashes, alone or at the end of a page URL.
export function pageId(ref: string): string {
  const hex = ref.replace(/-/g, '').match(/[0-9a-f]{32}(?=[^0-9a-f]*$)/i)?.[0]
  if (!hex) throw new Error(`${ref} is not a Notion page id or URL`)
  return hex.toLowerCase()
}

function title(page: { properties?: Record<string, { type: string; title?: RichText }> }) {
  const prop = Object.values(page.properties ?? {}).find((p) => p.type === 'title')
  return plain(prop?.title) || 'Untitled'
}

function blockText(b: Block): string {
  const body = b[b.type] as { rich_text?: RichText; checked?: boolean; title?: string; url?: string } | undefined
  const t = plain(body?.rich_text)
  switch (b.type) {
    case 'heading_1':
      return `# ${t}`
    case 'heading_2':
      return `## ${t}`
    case 'heading_3':
      return `### ${t}`
    case 'bulleted_list_item':
    case 'toggle':
      return `- ${t}`
    case 'numbered_list_item':
      return `1. ${t}`
    case 'to_do':
      return `- [${body?.checked ? 'x' : ' '}] ${t}`
    case 'code':
      return '```\n' + t + '\n```'
    case 'child_page':
    case 'child_database':
      return `[${b.type.replace('_', ' ')}: ${body?.title ?? ''}] id ${b.id}`
    case 'bookmark':
    case 'link_preview':
    case 'embed':
      return body?.url ?? ''
    case 'table_row':
      return '| ' + ((body as { cells?: RichText[] } | undefined)?.cells ?? []).map(plain).join(' | ') + ' |'
    default:
      return t
  }
}

// Read only: search and read pages. The keeper never writes to Notion.
export class Notion {
  constructor(private apiKey?: string) {}

  get ready() {
    return Boolean(this.apiKey)
  }

  private async call<T>(path: string, body?: unknown): Promise<T> {
    if (!this.apiKey) throw new Error('No Notion key: add one in Settings, or set NOTION_API_KEY')
    const res = await fetch(API + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Notion-Version': '2022-06-28',
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    })
    const json = await res.json()
    if (!res.ok) throw new Error(`Notion: ${json.message ?? res.status}`)
    return json as T
  }

  async search(query: string) {
    const r = await this.call<{
      results: {
        id: string
        object: string
        url: string
        last_edited_time: string
        title?: RichText
        properties?: never
      }[]
    }>('/search', { query, page_size: 20 })
    return r.results.map((p) => ({
      id: p.id,
      kind: p.object,
      title: p.object === 'database' ? plain(p.title) : title(p),
      url: p.url,
      edited: p.last_edited_time,
    }))
  }

  async page(ref: string) {
    const id = pageId(ref)
    const page = await this.call<{
      url: string
      last_edited_time: string
      properties?: never
    }>(`/pages/${id}`)
    const lines: string[] = []
    const walk = async (parent: string, depth: number) => {
      let cursor: string | undefined
      do {
        const r = await this.call<{
          results: Block[]
          next_cursor: string | null
        }>(`/blocks/${parent}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ''}`)
        for (const b of r.results) {
          lines.push('  '.repeat(depth) + blockText(b))
          if (b.has_children && depth < MAX_DEPTH && b.type !== 'child_page' && b.type !== 'child_database') await walk(b.id, depth + 1)
        }
        cursor = r.next_cursor ?? undefined
      } while (cursor)
    }
    await walk(id, 0)
    return `# ${title(page)}\n${page.url}\nLast edited ${page.last_edited_time}\n\n${lines.join('\n')}`
  }
}
