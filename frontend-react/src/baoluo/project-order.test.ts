import { describe, expect, it } from 'vitest'
import { prioritizeProjects } from './project-order'

describe('prioritizeProjects', () => {
  it('pins dsh-gateway then dsh-web and keeps the rest in original order', () => {
    const projects = [
      'workbench',
      'comfyui-neo',
      'dsh-web',
      'minio',
      'dsh-gateway',
      'postgres',
    ].map((id) => ({ id }))
    expect(prioritizeProjects(projects).map((row) => row.id)).toEqual([
      'dsh-gateway',
      'dsh-web',
      'workbench',
      'comfyui-neo',
      'minio',
      'postgres',
    ])
  })

  it('keeps remaining items stable when a preferred id is missing', () => {
    const projects = [
      { id: 'new-service' },
      { id: 'workbench' },
      { id: 'dsh-web' },
    ]
    expect(prioritizeProjects(projects).map((row) => row.id)).toEqual([
      'dsh-web',
      'new-service',
      'workbench',
    ])
  })
})
