import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { Cloud, RefreshCw } from 'lucide-react';
import { runStates, type RunState } from '../../../packages/shared/run-state.ts';
import { LanguageSelector } from '../../web/src/LanguageSelector.tsx';
import { t, uiMessage, useLocale } from '../../web/src/i18n.ts';
import type { PilotSnapshot } from '../src/snapshot.ts';
import './styles.css';

interface Projects {
  snapshotId: string;
  generatedAt: string;
  stale: boolean;
  reloadFailedAt: string | null;
  projects: PilotSnapshot['projects'];
}
interface Runs {
  runs: PilotSnapshot['runs'];
  nextOffset: number | null;
  total: number;
}
class HttpError extends Error {
  constructor(readonly status: number) {
    super('Request failed');
  }
}
async function readApi<T>(path: string, signal: AbortSignal): Promise<T | HttpError> {
  const response = await fetch('/api/v1/' + path, {
    signal,
    headers: { Accept: 'application/json' },
  });
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
    const error = new HttpError(response.ok ? 401 : response.status);
    // Cache an access denial in place of previously authorized data.
    if (error.status === 401 || error.status === 403) return error;
    throw error;
  }
  return response.json() as Promise<T>;
}
function requestError(error: Error) {
  if (error instanceof HttpError && error.status === 401)
    return t('Sign in through your Workspace gateway.');
  if (error instanceof HttpError && error.status === 403)
    return t('Your account does not have access to this Workspace.');
  return t('Could not load Workspace data. Try refreshing.');
}

const pageSize = 25;
function Dashboard() {
  const locale = useLocale();
  const [selected, setSelected] = useState('');
  const [status, setStatus] = useState<RunState | ''>('');
  const [page, setPage] = useState({ snapshotId: '', projectId: '', offset: 0 });
  const projects = useQuery({
    queryKey: ['cloud-projects'],
    queryFn: ({ signal }) => readApi<Projects>('projects', signal),
    refetchInterval: 10_000,
    retry: false,
  });
  const projectError = projects.data instanceof HttpError ? projects.data : projects.error;
  const data = projects.data instanceof HttpError ? undefined : projects.data;
  const current = data?.projects.find((project) => project.id === selected) ?? data?.projects[0];
  const snapshotId = data?.snapshotId ?? '';
  const projectId = current?.id ?? '';
  const offset = page.snapshotId === snapshotId && page.projectId === projectId ? page.offset : 0;
  const runs = useQuery({
    queryKey: ['cloud-runs', snapshotId, projectId, status, offset] as const,
    enabled: Boolean(snapshotId && projectId),
    retry: false,
    queryFn: async ({ signal }) => {
      const query = new URLSearchParams({
        snapshotId,
        offset: String(offset),
        limit: String(pageSize),
      });
      if (status) query.set('state', status);
      const result = await readApi<Runs>(
        `projects/${encodeURIComponent(projectId)}/runs?${query}`,
        signal,
      );
      return result instanceof HttpError ? result : { ...result, offset };
    },
    placeholderData: (previous, query) => {
      const key = query?.queryKey;
      if (key?.[1] === snapshotId && key[2] === projectId && key[3] === status) return previous;
    },
  });
  function changePage(next: number) {
    setPage({ snapshotId, projectId, offset: next });
  }
  const changed = runs.error instanceof HttpError && runs.error.status === 409;
  const { refetch: refetchProjects } = projects;
  useEffect(() => {
    if (changed) void refetchProjects({ cancelRefetch: false });
  }, [changed, refetchProjects, snapshotId]);

  const denied = runs.data instanceof HttpError;
  const result = runs.data instanceof HttpError || changed ? undefined : runs.data;
  const busy = projects.isFetching || runs.isFetching;
  async function refresh() {
    const result = await projects.refetch();
    if (
      result.isSuccess &&
      !(result.data instanceof HttpError) &&
      result.data.snapshotId === snapshotId &&
      projectId
    )
      await runs.refetch();
  }
  const formatter = new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  const time = (value?: string) => (value ? formatter.format(new Date(value)) : '—');
  return (
    <>
      <header className="topbar">
        <div className="brand">
          <Cloud size={20} aria-hidden="true" /> {t('AI Agent Workspace')}
        </div>
        <LanguageSelector />
      </header>
      <main>
        <div className="heading">
          <h1>{t('Cloud overview')}</h1>
          <button
            type="button"
            aria-disabled={busy}
            onClick={() => {
              if (!busy) void refresh();
            }}
          >
            <RefreshCw size={16} aria-hidden="true" /> {t('Refresh')}
          </button>
        </div>
        {data && !denied && (
          <p className="snapshot">
            {t('Snapshot generated {time}', { time: time(data.generatedAt) })}
          </p>
        )}
        {data?.stale && !denied && (
          <p className="notice" role="status">
            {t('This snapshot is stale.')}
          </p>
        )}
        {data?.reloadFailedAt && !denied && (
          <p className="notice" role="status">
            {t('Snapshot update failed. Showing the last available data.')}
          </p>
        )}
        {projects.isPending && <p role="status">{t('Loading projects…')}</p>}
        {projectError && (
          <p className="notice error" role="alert">
            {data
              ? t('Could not refresh projects. Showing the last available data.')
              : requestError(projectError)}
          </p>
        )}
        {runs.data instanceof HttpError && (
          <p className="notice error" role="alert">
            {requestError(runs.data)}
          </p>
        )}
        {data && !denied && (
          <div className="layout">
            <section className="panel" aria-labelledby="projects-title">
              <h2 id="projects-title">{t('Projects')}</h2>
              <ul className="projects">
                {data.projects.map((project) => (
                  <li key={project.id}>
                    <button
                      type="button"
                      aria-current={projectId === project.id ? 'true' : undefined}
                      onClick={() => {
                        if (projectId === project.id) return;
                        setSelected(project.id);
                        setStatus('');
                        changePage(0);
                      }}
                    >
                      <span>{project.name}</span>
                      {project.archived && <small>{t('Archived project')}</small>}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
            {current && (
              <section className="panel" aria-labelledby="runs-title">
                <div className="run-heading">
                  <h2 id="runs-title">{t('Run history')}</h2>
                  <span>{current.name}</span>
                </div>
                <div className="run-toolbar">
                  <label>
                    {t('Filter by run status')}
                    <select
                      value={status}
                      onChange={(event) => {
                        setStatus(event.currentTarget.value as RunState | '');
                        changePage(0);
                      }}
                    >
                      <option value="">{t('All run statuses')}</option>
                      {runStates.map((state) => (
                        <option key={state} value={state}>
                          {uiMessage(state)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <p className="run-count" role="status">
                    {runs.isPending || runs.isPlaceholderData
                      ? t('Loading runs…')
                      : result?.runs.length
                        ? t('Showing {first}–{last} of {total} runs', {
                            first: result.offset + 1,
                            last: result.offset + result.runs.length,
                            total: result.total,
                          })
                        : result &&
                          (status
                            ? t('No runs match this status.')
                            : t('No runs in this snapshot.'))}
                  </p>
                </div>
                {runs.error && (
                  <p className="notice error" role="alert">
                    {changed
                      ? t('The snapshot changed. Refresh to load the current runs.')
                      : result
                        ? t('Could not refresh runs. Showing the last available data.')
                        : requestError(runs.error)}
                  </p>
                )}
                {result && result.runs.length > 0 && (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th scope="col">{t('Run ID')}</th>
                          <th scope="col">{t('Run status')}</th>
                          <th scope="col">{t('Created at')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {result.runs.map((run) => (
                          <tr key={run.id}>
                            <td>
                              <code>{run.id}</code>
                            </td>
                            <td>
                              <span className="state" data-state={run.state}>
                                {uiMessage(run.state)}
                              </span>
                            </td>
                            <td>
                              <time dateTime={run.createdAt}>{time(run.createdAt)}</time>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {result && result.total > pageSize && (
                  <nav className="pagination" aria-label={t('Run pages')}>
                    <button
                      type="button"
                      aria-disabled={!result.offset || runs.isFetching}
                      onClick={() => {
                        if (result.offset && !runs.isFetching) changePage(result.offset - pageSize);
                      }}
                    >
                      {t('Previous page')}
                    </button>
                    <span>
                      {t('Page {number} of {total}', {
                        number: Math.floor(result.offset / pageSize) + 1,
                        total: Math.ceil(result.total / pageSize),
                      })}
                    </span>
                    <button
                      type="button"
                      aria-disabled={result.nextOffset === null || runs.isFetching}
                      onClick={() => {
                        if (result.nextOffset !== null && !runs.isFetching)
                          changePage(result.nextOffset);
                      }}
                    >
                      {t('Next page')}
                    </button>
                  </nav>
                )}
              </section>
            )}
          </div>
        )}
      </main>
    </>
  );
}

const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <QueryClientProvider client={new QueryClient()}>
      <Dashboard />
    </QueryClientProvider>,
  );
