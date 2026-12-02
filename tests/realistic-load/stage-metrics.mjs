const queryConcurrency = 6;
const maximumSeries = 256;
const scrapeStep = '5s';
const groupAuthorizationBudget = 'messenger_ws_group_authorization_budget_seconds';
const authorizationSlotHold = 'messenger_ws_authorization_slot_hold_seconds';

const histograms = {
  messenger_ws_command_queue_wait_seconds: 'kind',
  messenger_ws_command_predecessor_wait_seconds: 'kind,outcome',
  messenger_ws_command_ready_wait_seconds: 'kind,outcome',
  messenger_ws_command_service_seconds: 'kind,result',
  messenger_ws_send_admission_seconds: 'result',
  messenger_ws_group_authorization_seconds: 'result',
  [groupAuthorizationBudget]: 'kind,phase',
  [authorizationSlotHold]: 'path',
  messenger_ws_latest_authorization_slot_wait_seconds: 'result',
  messenger_ws_publish_seconds: 'result',
  messenger_ws_publish_capacity_wait_seconds: 'result',
  messenger_ws_publish_queue_wait_seconds: 'result',
  messenger_ws_publish_channel_acquisition_seconds: 'result',
  messenger_ws_publish_confirmation_seconds: 'result',
  messenger_ws_saved_event_lag_seconds: '',
  messenger_ws_fanout_seconds: '',
  messenger_database_query_seconds: 'entrypoint,outcome',
  messenger_database_transaction_seconds: 'entrypoint,outcome',
  hikaricp_connections_acquire_seconds: 'pool',
  messenger_command_queue_delay_seconds: 'kind',
  messenger_command_processing_seconds: 'kind',
  messenger_send_batch_transaction_seconds: 'outcome',
  messenger_send_chat_lock_acquire_seconds: '',
  messenger_send_transaction_hold_seconds: '',
  messenger_send_transaction_completion_seconds: '',
  messenger_outbox_stage_seconds: 'phase,outcome',
  messenger_outbox_publication_age_seconds: 'room_kind',
};

const counters = {
  messenger_ws_dependency_failures_total: 'operation,stage,reason',
  messenger_ws_error_frames_total: 'code',
  messenger_ws_subscription_refusals_total: 'reason',
  messenger_command_consumed_total: 'kind,outcome',
  messenger_command_result_total: 'result',
  messenger_command_acknowledgement_total: 'operation,result',
  messenger_outbox_publish_total: 'result',
  messenger_outbox_retained_total: 'reason',
  hikaricp_connections_timeout_total: 'pool',
};

const peaks = {
  messenger_ws_command_workers_active: 'sum by (pool)',
  messenger_ws_command_items: 'sum',
  rabbitmq_detailed_queue_messages_ready: 'max by (queue)',
  rabbitmq_detailed_queue_messages_unacked: 'max by (queue)',
  hikaricp_connections_pending: 'sum by (pool)',
  hikaricp_connections_active: 'sum by (pool)',
  messenger_outbox_pending: 'max',
  messenger_outbox_oldest_age_seconds: 'max',
};

function selector(metric) {
  if (metric.startsWith('messenger_database_') || metric.startsWith('hikaricp_')) {
    return metric + '{job="api"}';
  }
  return metric;
}

function sum(labels, expression) {
  return `sum${labels ? ` by (${labels})` : ''} (${expression})`;
}

function seconds(window) {
  return Number.parseInt(window, 10) / 1000;
}

function queries(window) {
  const hist = Object.entries(histograms).flatMap(([metric, labels]) => [
    [metric + '.count', sum(labels, `increase(${selector(metric + '_count')}[${window}])`)],
    ...(metric === groupAuthorizationBudget ? ['01', '99'] : ['99']).map(percentile => [
      metric + '.p' + percentile,
      `histogram_quantile(0.${percentile}, ${sum(['le', labels].filter(Boolean).join(','),
        `increase(${selector(metric + '_bucket')}[${window}])`)})`,
    ]),
  ]);
  return [
    ...hist,
    [authorizationSlotHold + '.releasedSlotSecondsPerSecond', `${sum('path', `increase(${authorizationSlotHold}_sum[${window}])`)} / ${seconds(window)}`],
    ...Object.entries(counters).map(([metric, labels]) => [metric + '.increase', sum(labels, `increase(${selector(metric)}[${window}])`)]),
    ...Object.entries(peaks).map(([metric, aggregate]) => [metric + '.peak',
      `max_over_time((${aggregate} (${selector(metric)}))[${window}:${scrapeStep}])`]),
    ['messenger_ws_authorization_slots_held.peak', `max by (path) (max_over_time(messenger_ws_authorization_slots_held[${window}]))`],
    ['scrapeHealth.minimum', `min by (job) (min_over_time(up{job=~"ws|api|rabbitmq-queues|command-processor|outbox-publisher"}[${window}]))`],
    ['outboxBacklogSampleHealth.minimum', `min(min_over_time(messenger_outbox_backlog_sample_healthy[${window}]))`],
  ];
}

async function query(base, expression, time, deadline) {
  const params = new URLSearchParams({ query: expression, time: time / 1000, limit: maximumSeries + 1 });
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(2500)]);
  try {
    const response = await fetch(`${base}/api/v1/query?${params}`, { signal, redirect: 'error' });
    if (!response.ok) return { error: 'http' + response.status };
    const body = await response.json();
    if (body.status !== 'success' || !Array.isArray(body.data?.result)) return { error: 'invalidResponse' };
    const result = body.data.result;
    return {
      series: result.slice(0, maximumSeries).map(row => {
        const value = Number(row.value?.[1]);
        return { labels: row.metric, value: Number.isFinite(value) ? value : null };
      }),
      ...(result.length > maximumSeries ? { truncated: true } : {}),
      ...(body.warnings?.length ? { warnings: body.warnings.length } : {}),
    };
  } catch (error) {
    return { error: deadline.aborted || signal.aborted ? 'timeout' : error instanceof SyntaxError ? 'invalidResponse' : 'unavailable' };
  }
}

export async function collectStageMetrics(base, report) {
  if (!base) return;
  const start = report.trafficStartedAt ?? report.startAt;
  if (!Number.isFinite(start)) return { error: 'missingTrafficStart' };
  const driverStages = report.metrics.stages ?? [];
  const stages = (driverStages.length ? driverStages : [{ atMs: 0, users: report.users }]).map(({ atMs, users }, index) => {
    const durationMs = (driverStages[index + 1]?.atMs ?? report.durationMs) - atMs;
    return { users, startMs: start + atMs, endMs: start + atMs + durationMs, durationMs, metrics: {} };
  });
  const jobs = stages.flatMap(stage => queries(stage.durationMs + 'ms').map(([name, expression]) => ({ stage, name, expression })));
  const deadline = AbortSignal.timeout(30_000);
  let next = 0;
  await Promise.all(Array.from({ length: queryConcurrency }, async () => {
    while (next < jobs.length) {
      const { stage, name, expression } = jobs[next++];
      stage.metrics[name] = deadline.aborted ? { error: 'timeout' } : await query(base, expression, stage.endMs - 1, deadline);
    }
  }));
  return { stages };
}
