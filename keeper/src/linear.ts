import type { Task, TreeNode } from './tree.js'

const API = 'https://api.linear.app/graphql'
export const ISSUE_ID = /^[A-Z][A-Z0-9]*-\d+$/

export type TicketState = 'filed' | 'started' | 'done' | 'canceled'

// Linear's workflow state types, mapped onto a task's lifecycle.
export function stateOf(type: string): TicketState {
  if (type === 'started') return 'started'
  if (type === 'completed') return 'done'
  if (type === 'canceled' || type === 'duplicate') return 'canceled'
  return 'filed'
}

export function issueBody(node: TreeNode, task: Task): string {
  const evidence = (node.evidence ?? []).filter((e) => e.url?.startsWith('https://'))
  return [
    `**Claim:** ${node.claim}`,
    `**Done when:** ${task.doneWhen}`,
    node.note ? `**Why it does not hold yet:** ${node.note}` : '',
    '+++ Agent notes',
    `Claim tree node: \`${node.key}\`. Drafted by ${task.by} on ${task.date}; the claim tree re-grades this claim once the change lands.`,
    ...evidence.map((e) => `- [${e.label}](${e.url})`),
    '+++',
  ]
    .filter(Boolean)
    .join('\n\n')
}

export class Linear {
  private teamId?: string

  constructor(
    private apiKey?: string,
    private team?: string,
  ) {}

  get ready() {
    return Boolean(this.apiKey && this.team)
  }

  private async gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    if (!this.apiKey) throw new Error('No Linear key: set LINEAR_API_KEY or linear.apiKey in the keeper config')
    const res = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: this.apiKey },
      body: JSON.stringify({ query, variables }),
    })
    const body = (await res.json()) as { data?: T; errors?: { message: string }[] }
    if (!res.ok || body.errors?.length) throw new Error(`Linear: ${body.errors?.map((e) => e.message).join('; ') || res.status}`)
    return body.data as T
  }

  async issue(id: string) {
    if (!ISSUE_ID.test(id)) throw new Error(`${id} is not an issue id like PE-123`)
    const { issue } = await this.gql<{ issue: { identifier: string; title: string; url: string; state: { name: string; type: string } } | null }>(
      `query($id: String!) { issue(id: $id) { identifier title url description state { name type } assignee { name } } }`,
      { id },
    )
    return issue
  }

  async search(term: string) {
    const { searchIssues } = await this.gql<{ searchIssues: { nodes: unknown[] } }>(
      `query($term: String!) { searchIssues(term: $term, first: 10) { nodes { identifier title url state { name type } } } }`,
      { term },
    )
    return searchIssues.nodes
  }

  async activeEmails(): Promise<string[]> {
    const { users } = await this.gql<{ users: { nodes: { email: string; active: boolean }[] } }>(`query { users(first: 250) { nodes { email active } } }`)
    return users.nodes.filter((u) => u.active).map((u) => u.email)
  }

  async states(ids: string[]): Promise<Record<string, TicketState>> {
    const valid = [...new Set(ids)].filter((id) => ISSUE_ID.test(id))
    if (!valid.length) return {}
    // One aliased query; ids are checked against ISSUE_ID above, so they are safe to inline.
    const query = `query { ${valid.map((id, i) => `i${i}: issue(id: "${id}") { identifier state { type } }`).join(' ')} }`
    const data = await this.gql<Record<string, { identifier: string; state: { type: string } } | null>>(query)
    return Object.fromEntries(
      Object.values(data)
        .filter((i) => i !== null)
        .map((i) => [i.identifier, stateOf(i.state.type)]),
    )
  }

  // Only the app calls this, from a person's click. The keeper agent has no tool that reaches it.
  async create(title: string, description: string): Promise<{ identifier: string; url: string }> {
    if (!this.team) throw new Error('No Linear team: set LINEAR_TEAM or linear.team in the keeper config')
    if (!this.teamId) {
      const { teams } = await this.gql<{ teams: { nodes: { id: string }[] } }>(
        `query($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id } } }`,
        { key: this.team },
      )
      this.teamId = teams.nodes[0]?.id
      if (!this.teamId) throw new Error(`No Linear team with key ${this.team}`)
    }
    const { issueCreate } = await this.gql<{ issueCreate: { success: boolean; issue: { identifier: string; url: string } } }>(
      `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { identifier url } } }`,
      { input: { teamId: this.teamId, title, description } },
    )
    if (!issueCreate.success) throw new Error('Linear did not create the issue')
    return issueCreate.issue
  }
}
