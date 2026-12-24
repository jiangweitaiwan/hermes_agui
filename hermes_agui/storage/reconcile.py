"""One-shot Host lease reconciliation; schedule independently of HTTP CPU allocation."""

from hermes_agui.storage.host_settings import load_adapters, open_host_pool
from hermes_agui.storage.run_events import RunEvents


def main():
    pool, _profiles = load_adapters("profiles")
    try:
        open_host_pool(pool)
        print(f"Interrupted expired runs: {RunEvents(pool).reconcile()}")
        from hermes_agui.storage.session_snapshots import SessionAdmission
        from hermes_agui.storage.completion_tasks import load_completion_tasks
        tasks = load_completion_tasks()
        for result in SessionAdmission(pool).due():
            if tasks and result.get('eventId'):
                tasks.notify(result['eventId'])
    finally:
        pool.close()


if __name__ == "__main__":
    main()
