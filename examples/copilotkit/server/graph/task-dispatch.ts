import type { PostgresDocumentIngestor } from "./postgres-ingest-queue";
import type { CloudTasksDelivery } from "./tasks";

/** Store methods resolve after commit; dispatch failures leave the outbox for reconciliation. */
export function bindTaskDispatch(queue: PostgresDocumentIngestor, tasks: Pick<CloudTasksDelivery,"enqueue">) {
  const dispatch = async (id: string) => {
    try {
      const {rows} = await queue.store.pool.query(`SELECT j.id FROM hermes_agui_runtime.graph_jobs j
        JOIN hermes_agui_runtime.task_deliveries d ON d.job=j.id
        JOIN hermes_agui_runtime.graph_sources s ON s.ns=j.ns AND s.id=j.source AND s.version=j.version
        WHERE j.id=$1 AND j.state='pending' AND j.available<=clock_timestamp() AND NOT s.deleted
        AND hermes_agui_runtime.acquire_graph_delivery()`,[id]);
      if (rows.length) await tasks.enqueue(id);
    } catch {
      console.error(JSON.stringify({event:"graph_task_dispatch",outcome:"failed",jobId:id}));
    }
  };
  const enqueue = queue.enqueue.bind(queue), retry = queue.retry.bind(queue);
  queue.enqueue = async (...args) => {
    const id = await enqueue(...args);
    await dispatch(id);
    return id;
  };
  queue.retry = async (...args) => {
    await retry(...args);
    await dispatch(args[1]);
  };
}
