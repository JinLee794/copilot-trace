// Live, read-only smoke test against real pull requests. Skipped unless TRACE_LIVE_GITHUB=1 and `gh` is signed in.
// It only reads: the transport has no write path (see tests/github.test.ts).
import { describe, expect, it } from 'vitest'
import { GhCliTransport } from '../src/main/github'

const live = process.env.TRACE_LIVE_GITHUB === '1'
const gh = new GhCliTransport()

describe.skipIf(!live)('GitHub transport, live (read-only)', () => {
  it('reads metadata, files, merge base, file content and discussion of a real pull request', async () => {
    const meta = (await gh.graphql('github.com', 'meta', { owner: 'JinLee794', name: 'copilot-trace', number: 1 })) as {
      repository: { pullRequest: { id: string; headRefOid: string; baseRefOid: string; changedFiles: number } }
    }
    const pr = meta.repository.pullRequest
    expect(pr.headRefOid).toBe('29e3e8de21606053f6783ef4972d9dabbcfc0be1')
    expect(pr.changedFiles).toBe(135)

    const files = await gh.pullFiles('github.com', 'JinLee794', 'copilot-trace', 1)
    expect(files.entries).toHaveLength(135)
    expect(files.capped).toBe(false)
    // GitHub lists some files of this very large pull request without a patch and with zero counts.
    expect(files.entries.some((entry) => !entry.patched && entry.additions === 0 && entry.deletions === 0)).toBe(true)

    const base = await gh.mergeBase('github.com', 'JinLee794', 'copilot-trace', pr.baseRefOid, pr.headRefOid)
    expect(base).toBe('875ca4c902923471d9ca1388232ac534c9f7aa6d')

    const infra = await gh.fileAt('github.com', 'JinLee794', 'copilot-trace', 'src/core/arch/infra.ts', pr.headRefOid)
    expect(infra.kind).toBe('file')
    expect(await gh.fileAt('github.com', 'JinLee794', 'copilot-trace', 'src/core', pr.headRefOid)).toEqual({ kind: 'other', type: 'dir' })
    expect(await gh.fileAt('github.com', 'JinLee794', 'copilot-trace', 'does-not-exist.txt', pr.headRefOid)).toEqual({ kind: 'missing' })

    const discussion = (await gh.graphql('github.com', 'discussion', { owner: 'JinLee794', name: 'copilot-trace', number: 1, first: 30 })) as {
      repository: { pullRequest: { comments: { totalCount: number; nodes: { id: string; author: { __typename: string } | null }[] } } }
    }
    expect(discussion.repository.pullRequest.comments.totalCount).toBe(2)
  }, 120_000)

  it('reads review threads, replies and reviews of a real public pull request', async () => {
    const vars = { owner: 'jupnp', name: 'jupnp', number: 436 }
    const threads = (await gh.graphql('github.com', 'threads', { ...vars, first: 30 })) as {
      repository: { pullRequest: { reviewThreads: { totalCount: number; nodes: { id: string; head: { nodes: { author: { login: string; __typename: string } }[] } }[] } } }
    }
    const nodes = threads.repository.pullRequest.reviewThreads.nodes
    expect(nodes.length).toBeGreaterThan(0)

    const reviews = (await gh.graphql('github.com', 'reviews', { ...vars, first: 30 })) as {
      repository: { pullRequest: { reviews: { totalCount: number; nodes: unknown[] } } }
    }
    expect(reviews.repository.pullRequest.reviews.totalCount).toBeGreaterThan(0)

    const detail = (await gh.graphql('github.com', 'thread', { id: nodes[0].id, first: 100 })) as { node: { pullRequest: { id: string }; comments: { totalCount: number } } }
    expect(detail.node.comments.totalCount).toBeGreaterThan(0)
  }, 120_000)
})
