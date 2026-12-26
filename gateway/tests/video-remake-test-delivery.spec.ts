import { describe, expect, it, vi } from 'vitest'
import { VideoRemake } from '../src/video-remake.ts'
import { isTestDeliveryEligible } from '../src/video-remake-test-delivery.ts'

describe('test delivery eligibility', () => {
  it('allows only actionable jobs owned by the literal test account', () => {
    for (const stage of ['pending', 'claimed', 'delivering']) {
      expect(isTestDeliveryEligible({ owner: 'test', stage })).toBe(true)
      for (const owner of ['Test', ' test', 'test ', 'test-2', 'customer']) {
        expect(isTestDeliveryEligible({ owner, stage })).toBe(false)
      }
    }
  })

  it('excludes cancelled, rejected, delivered and unsubmitted jobs', () => {
    for (const stage of ['cancelled', 'rejected', 'delivered', 'staging', 'submitting', 'unknown']) {
      expect(isTestDeliveryEligible({ owner: 'test', stage })).toBe(false)
    }
  })
})

function deliveryHarness(owner: string, stage: string) {
  const job = { id: 'job', owner, stage, revision: null, simulated: 0, filename: null, directory: null,
    repair: null, base_job_id: null }
  const update = vi.fn(() => ({ changes: 1 }))
  const copyTestSource = vi.fn(async () => 'test-source.webm')
  const claim = vi.fn(async () => { job.stage = 'claimed' })
  const deliveryFile = vi.fn(async () => ({ path: 'final.mp4', entry: { size: 20 } }))
  const validTestMp4 = vi.fn(async () => true)
  const instance = Object.assign(Object.create(VideoRemake.prototype) as object, {
    operatorJob: () => job, claim, copyTestSource, deliveryFile, validTestMp4,
    jalenJob: () => undefined, assertCurrent: () => {},
    settings: { deliveryDir: 'shared' }, db: { prepare: () => ({ run: update }) },
    finishDelivery: vi.fn(async () => {}), scheduleOutbox: () => {},
  }) as unknown as { deliver(id: string, actor: object, filename?: string): Promise<object> }
  const actor = { account: { name: 'operator', principal: 'operator-id' }, verifyOnGateway: true }
  return { job, update, copyTestSource, claim, deliveryFile, validTestMp4,
    deliver: (filename?: string) => instance.deliver(job.id, actor, filename) }
}

describe('test delivery behavior', () => {
  it('claims a pending test job and prefers a valid final file', async () => {
    const h = deliveryHarness('test', 'pending')
    await expect(h.deliver('final.mp4')).resolves.toMatchObject({ stage: 'delivered', filename: 'final.mp4' })
    expect(h.claim).toHaveBeenCalledOnce()
    expect(h.copyTestSource).not.toHaveBeenCalled()
    expect(h.update).toHaveBeenCalledWith('final.mp4', 'shared', 0, 'job')
  })

  it('uses the private source when the final is invalid', async () => {
    const h = deliveryHarness('test', 'claimed')
    h.validTestMp4.mockResolvedValue(false)
    await expect(h.deliver('final.mp4')).resolves.toMatchObject({
      stage: 'delivered', filename: 'test-source.webm', directory: '测试交付', simulated: true,
    })
    expect(h.update).toHaveBeenCalledWith('test-source.webm', '测试交付', 1, 'job')
  })

  it('does not auto-claim or simulate a regular job, or deliver a cancelled job', async () => {
    const regular = deliveryHarness('customer', 'pending')
    await expect(regular.deliver('final.mp4')).rejects.toThrow()
    expect(regular.claim).not.toHaveBeenCalled()
    const cancelled = deliveryHarness('test', 'cancelled')
    await expect(cancelled.deliver()).rejects.toThrow()
    expect(cancelled.copyTestSource).not.toHaveBeenCalled()
  })
})
