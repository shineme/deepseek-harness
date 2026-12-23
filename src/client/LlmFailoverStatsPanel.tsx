/**
 * Live statistics and monitoring panel for LLM failover switches, round-robin
 * rotations, upstream error reasons, per-model invocation counts, and content
 * refusal fallback usage.
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import type {
  FailoverRuntimeStatus,
  FailoverStatistics,
  FailoverSwitchEvent,
  UpstreamErrorKind,
  UpstreamErrorReasonStats,
} from '../types.ts'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { LlmFailoverPanelFace } from './controller.ts'
import type { LlmFailoverPanelProps } from './LlmFailoverPanel.tsx'
import type { LlmFailoverLocaleKey } from './locales.ts'
import css from './LlmFailoverPanel.module.css'

/** Main panel and sidebar entry id for the standalone failover statistics view. */
export const STATS_PANEL_ID = 'llm-failover-stats' as MainPanelId

/** Framework-derived props when mounted as a `main` panel page. */
export type LlmFailoverStatsPageProps =
  PropsRuntime<'main'>
  & PropsLocale<'settings.llmFailover'>
  & InjectFace<LlmFailoverPanelFace>

type EventFilter = 'all' | 'failover' | 'refusal'

const EMPTY_STATS: FailoverStatistics = {
  startedAt: 0,
  totalRequests: 0,
  totalModelCalls: 0,
  totalSuccessCalls: 0,
  totalUpstreamErrors: 0,
  totalFailoverSwitches: 0,
  successfulFailoverSwitches: 0,
  failedFailoverSwitches: 0,
  totalRoundRobinRotations: 0,
  totalRefusalFallbacks: 0,
  successfulRefusalFallbacks: 0,
  failedRefusalFallbacks: 0,
  modelCalls: [],
  errorReasons: [],
}

function errorKindLabel(kind: UpstreamErrorKind, t: (key: LlmFailoverLocaleKey) => string): string {
  if (kind === 'failover') return t('reasonKindFailover')
  if (kind === 'refusal') return t('reasonKindRefusal')
  return t('reasonKindOther')
}

function errorKindTone(kind: UpstreamErrorKind): 'warning' | 'info' | 'neutral' {
  if (kind === 'failover') return 'warning'
  if (kind === 'refusal') return 'info'
  return 'neutral'
}

function errorBarClass(kind: UpstreamErrorKind): string | undefined {
  if (kind === 'failover') return css.barFillWarning
  if (kind === 'refusal') return css.barFillInfo
  return css.barFillDanger
}

function formatSharePercent(value: number, total: number): string {
  if (total <= 0) return '0%'
  return `${String(Math.round((value / total) * 100))}%`
}

function widthPercentStyle(value: number, total: number): { width: string } {
  if (total <= 0 || value <= 0) return { width: '0%' }
  const pct = Math.max(4, Math.min(100, Math.round((value / total) * 100)))
  return { width: `${String(pct)}%` }
}

function formatTopErrorSummary(
  top: UpstreamErrorReasonStats | undefined,
  t: (key: LlmFailoverLocaleKey) => string,
): string {
  if (top === undefined) return t('errorReasonsEmpty')
  if (top.status !== undefined) {
    return `${t('httpLabel')} ${String(top.status)} · ${top.code} (${String(top.count)})`
  }
  return `${top.code} (${String(top.count)})`
}

function formatFallbackRouteSummary(
  runtime: FailoverRuntimeStatus | null,
  t: (key: LlmFailoverLocaleKey) => string,
): string {
  const rf = runtime?.refusalFallback
  if (rf === undefined || !rf.enabled || rf.provider.length === 0 || rf.model.length === 0) {
    return t('kpiFallbackDisabled')
  }
  return `${t('kpiFallbackRouteSub')}: ${rf.provider}/${rf.model}`
}

function strategyLabel(runtime: FailoverRuntimeStatus | null, t: (key: LlmFailoverLocaleKey) => string): string {
  if (runtime?.strategy === 'round-robin') return t('strategyRoundRobin')
  return t('strategyFailover')
}

function matchesEventFilter(event: FailoverSwitchEvent, filter: EventFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'refusal') return event.trigger === 'refusal'
  return event.trigger !== 'refusal'
}

/**
 * Sidebar icon glyph for the failover statistics panel.
 * @param props - sidebar panel icon runtime props supplying icon size.
 * @returns inline SVG analytics icon.
 */
export function FailoverStatsPanelIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 19h16" />
      <path d="M7 16v-5" />
      <path d="M12 16V7" />
      <path d="M17 16v-8" />
    </svg>
  )
}

/**
 * Shared statistics dashboard rendered inside both the Settings/Plugins tab and
 * the standalone left-sidebar panel page.
 * @param props - locale binding and injected failover controller face.
 * @returns responsive KPI cards, error-reason breakdown, model table, and transition log.
 */
export function LlmFailoverStatsView(props: LlmFailoverPanelProps & { readonly standalone?: boolean }) {
  const { t, resetHealth, resetStats, refresh, standalone = false } = props
  const state = props.useFailoverPanel(snapshot => snapshot)
  const { runtime } = state
  const stats = runtime?.stats ?? EMPTY_STATS
  const [eventFilter, setEventFilter] = useState<EventFilter>('all')

  const totalRotations = stats.totalFailoverSwitches + stats.totalRoundRobinRotations
  const topError = stats.errorReasons[0]
  const filteredEvents = (runtime?.recentEvents ?? []).filter(event => matchesEventFilter(event, eventFilter))

  const handleResetHealth = useCallback(() => {
    resetHealth()
  }, [resetHealth])

  const handleResetStats = useCallback(() => {
    resetStats()
  }, [resetStats])

  const handleRefresh = useCallback(() => {
    refresh()
  }, [refresh])

  const showAllEvents = useCallback(() => {
    setEventFilter('all')
  }, [])

  const showFailoverEvents = useCallback(() => {
    setEventFilter('failover')
  }, [])

  const showRefusalEvents = useCallback(() => {
    setEventFilter('refusal')
  }, [])

  const startedText = stats.startedAt > 0
    ? `${t('statsSince')}: ${new Date(stats.startedAt).toLocaleString()}`
    : t('statsSubtitle')

  return (
    <div className={css.statsStack}>
      <section className={css.section}>
        <div className={css.sectionHead}>
          <div className={css.rowText}>
            <div className={css.badgeLine}>
              <h3 className={css.sectionTitle}>{standalone ? t('statusHeading') : t('statsTitle')}</h3>
              {runtime !== null && (
                <Tag tone={runtime.enabled ? 'success' : 'neutral'}>
                  {runtime.enabled ? t('statusEnabled') : t('statusDisabled')}
                </Tag>
              )}
              {runtime !== null && (
                <Tag tone="info">{strategyLabel(runtime, t)}</Tag>
              )}
            </div>
            <span className={css.hint}>{startedText}</span>
          </div>
          <div className={css.actionRow}>
            <Button variant="outline" size="sm" onClick={handleRefresh}>
              {t('retryLoad')}
            </Button>
            <Button variant="outline" size="sm" onClick={handleResetHealth}>
              {t('resetAllHealth')}
            </Button>
            <Button variant="outline" size="sm" onClick={handleResetStats}>
              {t('resetStats')}
            </Button>
          </div>
        </div>

        {state.loadError !== null ? (
          <p className={css.errorText} role="alert">{`${t('loadError')} ${state.loadError}`}</p>
        ) : null}

        <div className={css.kpiGrid}>
          <div className={css.kpiCard}>
            <span className={css.kpiLabel}>{t('kpiModelCalls')}</span>
            <span className={css.kpiValue}>{String(stats.totalModelCalls)}</span>
            <span className={css.kpiSub}>
              {`${t('kpiRequestsSub')}: ${String(stats.totalRequests)} · ${t('kpiSuccessSub')}: ${String(stats.totalSuccessCalls)}`}
            </span>
          </div>

          <div className={css.kpiCard}>
            <span className={css.kpiLabel}>{t('kpiRotations')}</span>
            <span className={css.kpiValue}>{String(totalRotations)}</span>
            <span className={css.kpiSub}>
              {`${t('kpiFailoverSub')}: ${String(stats.totalFailoverSwitches)} (${String(stats.successfulFailoverSwitches)}/${String(stats.failedFailoverSwitches)}) · ${t('kpiRoundRobinSub')}: ${String(stats.totalRoundRobinRotations)}`}
            </span>
          </div>

          <div className={css.kpiCard}>
            <span className={css.kpiLabel}>{t('kpiUpstreamErrors')}</span>
            <span className={css.kpiValue}>{String(stats.totalUpstreamErrors)}</span>
            <span className={css.kpiSub}>
              {`${t('kpiReasonKindsSub')}: ${String(stats.errorReasons.length)} · ${formatTopErrorSummary(topError, t)}`}
            </span>
          </div>

          <div className={css.kpiCard}>
            <span className={css.kpiLabel}>{t('kpiRefusalFallbacks')}</span>
            <span className={css.kpiValue}>{String(stats.totalRefusalFallbacks)}</span>
            <span className={css.kpiSub}>
              {`${t('eventSucceeded')}: ${String(stats.successfulRefusalFallbacks)} · ${t('eventFailed')}: ${String(stats.failedRefusalFallbacks)}`}
            </span>
            <span className={css.kpiMeta}>{formatFallbackRouteSummary(runtime, t)}</span>
          </div>
        </div>
      </section>

      <section className={css.section}>
        <div className={css.sectionHead}>
          <h3 className={css.sectionTitle}>{t('errorReasonsHeading')}</h3>
          <Tag tone={stats.errorReasons.length > 0 ? 'warning' : 'neutral'}>
            {`${String(stats.errorReasons.length)} · ${String(stats.totalUpstreamErrors)}`}
          </Tag>
        </div>

        {stats.errorReasons.length === 0 ? (
          <p className={css.emptyText}>{t('errorReasonsEmpty')}</p>
        ) : (
          <ul className={css.reasonList}>
            {stats.errorReasons.map(reason => (
              <li key={reason.key} className={css.reasonCard}>
                <div className={css.reasonTop}>
                  <span className={css.reasonBadges}>
                    <Tag tone={errorKindTone(reason.kind)}>{errorKindLabel(reason.kind, t)}</Tag>
                    {reason.status !== undefined
                      ? <Tag tone="warning">{`${t('httpLabel')} ${String(reason.status)}`}</Tag>
                      : null}
                    <span className={css.eventRoute}>{reason.code}</span>
                  </span>
                  <span className={css.reasonCount}>
                    {`${String(reason.count)} (${formatSharePercent(reason.count, stats.totalUpstreamErrors)})`}
                  </span>
                </div>
                <div className={css.barTrack}>
                  <div
                    className={clsx(css.barFill, errorBarClass(reason.kind))}
                    style={widthPercentStyle(reason.count, stats.totalUpstreamErrors)}
                  />
                </div>
                <div className={css.reasonFoot}>
                  <span className={css.reasonMsg}>{reason.sampleMessage}</span>
                  <span className={css.cacheMeta}>
                    {`${reason.lastRoute} · ${new Date(reason.lastSeenAt).toLocaleTimeString()}`}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={css.section}>
        <div className={css.sectionHead}>
          <h3 className={css.sectionTitle}>{t('modelCallsHeading')}</h3>
          <Tag tone="info">{String(stats.modelCalls.length)}</Tag>
        </div>

        {stats.modelCalls.length === 0 ? (
          <p className={css.emptyText}>{t('modelCallsEmpty')}</p>
        ) : (
          <div className={css.tableWrap}>
            <table className={css.statsTable}>
              <thead>
                <tr>
                  <th>{t('colModel')}</th>
                  <th className={css.numHead}>{t('colTotalCalls')}</th>
                  <th className={css.numHead}>{t('colSuccess')}</th>
                  <th className={css.numHead}>{t('colErrors')}</th>
                  <th className={css.numHead}>{t('colRefusals')}</th>
                  <th className={css.numHead}>{t('colFailoverIn')}</th>
                  <th className={css.numHead}>{t('colRefusalIn')}</th>
                  <th className={css.numHead}>{t('colLastCalled')}</th>
                </tr>
              </thead>
              <tbody>
                {stats.modelCalls.map(row => (
                  <tr key={`${row.provider}\0${row.model}`}>
                    <td className={css.modelCell}>
                      <span className={css.eventRoute}>{`${row.provider}/${row.model}`}</span>
                      <div className={css.barTrack}>
                        <div
                          className={clsx(css.barFill, css.barFillInfo)}
                          style={widthPercentStyle(row.totalCalls, stats.totalModelCalls)}
                        />
                      </div>
                    </td>
                    <td className={css.numCell}>{String(row.totalCalls)}</td>
                    <td className={css.numCell}>{String(row.successCalls)}</td>
                    <td className={css.numCell}>{String(row.errorCalls)}</td>
                    <td className={css.numCell}>{String(row.refusalCalls)}</td>
                    <td className={css.numCell}>{String(row.failoverInCount)}</td>
                    <td className={css.numCell}>{String(row.refusalFallbackInCount)}</td>
                    <td className={css.numCell}>
                      {row.lastCalledAt === null ? t('neverCalled') : new Date(row.lastCalledAt).toLocaleTimeString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className={css.section}>
        <div className={css.sectionHead}>
          <div className={css.rowText}>
            <h3 className={css.sectionTitle}>{t('recentEventsHeading')}</h3>
            <span className={css.hint}>
              {`${t('cursorLabel')}: ${String(runtime?.activeCursor ?? 0)} · ${t('refusalRecoveriesLabel')}: ${String(runtime?.refusalFallbackCount ?? 0)}`}
            </span>
          </div>
          <div className={css.filterBar} role="group" aria-label={t('recentEventsHeading')}>
            <button
              type="button"
              aria-pressed={eventFilter === 'all'}
              className={clsx(css.chip, eventFilter === 'all' && css.chipActive)}
              onClick={showAllEvents}
            >
              {t('filterAll')}
            </button>
            <button
              type="button"
              aria-pressed={eventFilter === 'failover'}
              className={clsx(css.chip, eventFilter === 'failover' && css.chipActive)}
              onClick={showFailoverEvents}
            >
              {t('filterFailover')}
            </button>
            <button
              type="button"
              aria-pressed={eventFilter === 'refusal'}
              className={clsx(css.chip, eventFilter === 'refusal' && css.chipActive)}
              onClick={showRefusalEvents}
            >
              {t('filterRefusal')}
            </button>
          </div>
        </div>

        {filteredEvents.length === 0 ? (
          <p className={css.emptyText}>{t('recentEventsEmpty')}</p>
        ) : (
          <ul className={css.eventsList}>
            {filteredEvents.map((event, index) => (
              <li key={`${String(event.timestamp)}-${String(index)}`} className={css.eventRow}>
                <div className={css.eventPrimary}>
                  <span className={css.eventRoute}>
                    {`${event.fromProvider}/${event.fromModel} → ${event.toProvider}/${event.toModel}`}
                  </span>
                  <span className={css.eventMeta}>
                    <Tag tone={event.trigger === 'refusal' ? 'info' : 'warning'}>
                      {event.trigger === 'refusal' ? t('eventRefusal') : t('eventFailover')}
                    </Tag>
                    <Tag tone={event.succeeded ? 'success' : 'danger'}>
                      {event.succeeded ? t('eventSucceeded') : t('eventFailed')}
                    </Tag>
                    {event.status !== undefined
                      ? <Tag tone="warning">{`${t('httpLabel')} ${String(event.status)}`}</Tag>
                      : null}
                    <span>{event.code}</span>
                    <span>{new Date(event.timestamp).toLocaleTimeString()}</span>
                  </span>
                </div>
                {event.message.length > 0 ? <span className={css.eventMsg}>{event.message}</span> : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

/**
 * Full-page wrapper when the statistics panel is opened from the left sidebar.
 * @param props - main slot props with locale binding and failover controller face.
 * @returns scrollable statistics page refreshing on mount.
 */
export function LlmFailoverStatsPage(props: LlmFailoverStatsPageProps) {
  const { refresh, t } = props
  useEffect(() => {
    refresh()
  }, [refresh])

  return (
    <div className={css.statsPage}>
      <div className={css.statsPageInner}>
        <header className={css.header}>
          <h2 className={css.title}>{t('statsTitle')}</h2>
          <p className={css.description}>{t('statsSubtitle')}</p>
        </header>
        <LlmFailoverStatsView {...props} standalone />
      </div>
    </div>
  )
}
