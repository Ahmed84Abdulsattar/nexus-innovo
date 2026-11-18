import { useQuery } from '@tanstack/react-query';
import { projectDetailSchema, projectPageSchema, projectSummarySchema } from '@nexus/shared';
import { api } from '../client';

export const projectsQueryKey = ['projects'] as const;

/** First page of GET /v1/projects. Paging, filters and sorting arrive with S2-04 / S2-05. */
export async function fetchProjects() {
  const { data } = await api.GET('/v1/projects');
  if (!data) throw new Error('GET /v1/projects returned no body.');
  return projectPageSchema.parse(data);
}

export function useProjects() {
  return useQuery({ queryKey: projectsQueryKey, queryFn: fetchProjects });
}

/** GET /v1/projects/summary: counts by state, district and type over the caller's projects. */
export async function fetchProjectsSummary() {
  const { data } = await api.GET('/v1/projects/summary');
  if (!data) throw new Error('GET /v1/projects/summary returned no body.');
  return projectSummarySchema.parse(data);
}

export function useProjectsSummary() {
  return useQuery({ queryKey: ['projects', 'summary'], queryFn: fetchProjectsSummary });
}

/** GET /v1/projects/{projectId}: the list item plus the details only the project page needs. */
export async function fetchProject(projectId: string) {
  const { data } = await api.GET('/v1/projects/{projectId}', {
    params: { path: { projectId } },
  });
  if (!data) throw new Error('GET /v1/projects/{projectId} returned no body.');
  return projectDetailSchema.parse(data);
}

export function useProject(projectId: string) {
  return useQuery({
    queryKey: ['projects', 'detail', projectId],
    queryFn: () => fetchProject(projectId),
  });
}
