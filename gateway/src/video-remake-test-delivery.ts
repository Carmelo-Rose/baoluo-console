/** Test delivery is available only to the literal test account on actionable jobs. */
export function isTestDeliveryEligible(job: { owner: string; stage: string }): boolean {
  return job.owner === 'test' && (job.stage === 'pending' || job.stage === 'claimed' || job.stage === 'delivering')
}
