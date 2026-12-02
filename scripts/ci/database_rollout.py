"""Conservative maintenance-window rollout; SQL/release transitions never image-rollback."""
import json
import os
from copy import deepcopy
import subprocess
import time

from scripts.ci.llm_rollout import RolloutState, SERVICES, JOBS, TAG, task, traffic, tags, config_hash, require, Blocked
from scripts.ci.llm_rollout import error_details

class DatabaseRollout(RolloutState):
    def __init__(self, *args, database_job, host_job, schedulers, queues=None, drain_seconds=300, **kwargs):
        super().__init__(*args, **kwargs)
        require(database_job and host_job and database_job != host_job, 'Two dedicated preparation Job templates required')
        require(schedulers and len(set(schedulers)) == len(schedulers), 'Explicit Scheduler inventory required')
        self.database_job, self.host_job, self.schedulers = database_job, host_job, schedulers
        from scripts.ci.event_queues import QueueControl
        require(30 <= drain_seconds <= 1800, 'Invalid drain budget')
        self.drain_seconds = drain_seconds
        self.deadline = None
        self.queues = QueueControl(self.cloud.project, self.cloud.region, queues,
                                   self.result.setdefault('queues', []))
        self.maintenance = False
        self.preparation = []
        self.result['database_operations'] = self.preparation
        self.result['rollback_policy'] = 'No automatic old-Image rollback after maintenance starts'

    def capture_resource_states(self):
        from scripts.ci.unified_rollout import capture_resource_states
        capture_resource_states(self)

    def unified_preflight(self):
        from scripts.ci.unified_rollout import preflight
        preflight(self)

    def commit_active(self):
        from scripts.ci.unified_rollout import commit
        commit(self)

    def scheduler(self, action, name=None):
        entry = {'scheduler': name, 'operation': action, 'status': 'STARTED'}
        if action != 'list':
            self.result.setdefault('scheduler_actions', []).append(entry)
            self.save()
        def call(operation):
            args = ['gcloud', 'scheduler', 'jobs', operation]
            if name:
                args.append(name)
            result = subprocess.run([*args, '--project=' + self.cloud.project,
                                     '--location=' + self.cloud.region, '--format=json', '--quiet'],
                                    capture_output=True, text=True, timeout=60, check=False)
            require(result.returncode == 0, 'Scheduler ' + operation + ' failed')
            return json.loads(result.stdout or '{}')
        if action not in ('pause', 'resume'):
            result = call(action)
            entry['status'] = 'PASS'
            return result
        desired = 'PAUSED' if action == 'pause' else 'ENABLED'
        current = call('describe')
        if current.get('state') != desired:
            call(action)
            current = call('describe')
        require(current.get('state') == desired, 'Scheduler state read-back failed: ' + name)
        entry.update(status='PASS', state=current.get('state'))
        return current

    def inventory(self):
        if not getattr(self, 'clean', False):
            require(os.environ.get('LLM_PAUSED_SCHEDULER_RUN_VERIFIED') == 'true', 'Operator verification of paused Scheduler RunJob is required before maintenance')
        if getattr(self, 'deployment_config', None):
            self.capture_resource_states()
        else:
            self.queues.verify('PAUSED' if getattr(self, 'recovering', False) else 'RUNNING')
        for name in ('hermes-host', 'hermes-worker'):
            policy = self.cloud.call('services', 'get-iam-policy', name)
            require(not any(b.get('role') == 'roles/run.invoker' and any(m in {'allUsers','allAuthenticatedUsers'} for m in b.get('members', [])) for b in policy.get('bindings', [])), 'Private Cloud Run invoker policy required: ' + name)
            require(self.old[name].get('metadata', {}).get('annotations', {}).get('run.googleapis.com/invoker-iam-disabled') != 'true', 'Cloud Run IAM check must remain enabled')
        if not getattr(self, 'clean', False):
            for name, key in (('hermes-host', 'completionFence'), ('hermes-worker', 'graphFence')):
                capability = self.cloud.capabilities(self.old[name]['status']['url'])
                require(capability.get(key) == 1, 'Legacy consumer requires operator bootstrap before automatic rollout: ' + name)
            require(task(self.old['hermes-completion'], True)['containers'][0]['image'] == task(self.old['hermes-host'])['containers'][0]['image'], 'Completion Job must use the fence-aware Host image')
        require(os.environ.get('LLM_MANAGED_PRODUCERS_CONFIRMED') == 'true',
                'Operator must confirm queue producers/consumers are fully managed')
        scheduled = self.scheduler('list')
        found = {item['name'].split('/')[-1]: item for item in scheduled}
        require(set(self.schedulers).issubset(found), 'Scheduler inventory incomplete')
        # Unknown Scheduler consumers of this app would invalidate quiescence.
        for name, item in found.items():
            uri = item.get('httpTarget', {}).get('uri', '')
            consumes = any(job in uri for job in JOBS) or any(
                value['status']['url'].split('://')[-1] in uri for key, value in self.old.items() if key in SERVICES)
            require(not consumes or name in self.schedulers, 'Unknown application Scheduler: ' + name)
        for name in self.schedulers:
            require(found[name]['state'] in ({'PAUSED', 'ENABLED'} if getattr(self, 'recovering', False) or getattr(self, 'deployment_config', None) else {'ENABLED'}), 'Scheduler must start ENABLED: ' + name)
        for name in (self.database_job, self.host_job):
            resource = self.cloud.call('jobs', 'describe', name)
            spec = task(resource, True)
            require(len(spec['containers']) == 1 and spec.get('maxRetries', 0) == 0,
                    'Preparation Job needs one container and max-retries=0')
            self.old[name] = resource
            container = spec['containers'][0]
            expected = ['node'] if name == self.database_job else ['python']
            require(container.get('command') == expected, 'Unexpected preparation entrypoint')
            args = container.get('args', [])
            require(args[:3] == ['--import', 'tsx', 'server/storage/deployment-cli.ts'] if name == self.database_job
                    else args == ['-m', 'hermes_agui.storage.migrate'], 'Unexpected preparation arguments')

        worker = [n for n in self.schedulers if found[n].get('httpTarget', {}).get('uri') ==
                  self.old['hermes-worker']['status']['url'] + '/internal/jobs/reconcile']
        require(len(worker) == 1, 'Exactly one authenticated Worker reconciliation Scheduler required')
        target = found[worker[0]]['httpTarget']
        require(target.get('oidcToken') and any(k.lower() == 'x-worker-token' for k in target.get('headers', {})),
                'Worker Scheduler needs OIDC and business token')
        if getattr(self, 'deployment_config', None):
            self.result.setdefault('original_schedulers', {n: found[n]['state'] for n in self.schedulers})
        self.worker_scheduler = worker[0]
        for job in JOBS:
            matching = [item['httpTarget'] for name,item in found.items() if name in self.schedulers and item.get('httpTarget', {}).get('uri', '').endswith('/jobs/' + job + ':run')]
            require(len(matching) == 1 and matching[0].get('oauthToken'), 'Business Job Scheduler target/OAuth inventory mismatch: ' + job)
        from scripts.ci.completion_rollout import prepare_completion
        prepare_completion(self)
        completion = task(self.old['hermes-completion'], True)['containers'][0]
        if not getattr(self, 'clean', False):
            require('--once' in completion.get('args', []) or '--drain' in completion.get('args', []),
                'Legacy Completion Job must use bounded --once or --drain')
        self.idle_jobs([self.database_job, self.host_job])

    def execute(self, name, *args):
        execution = self.cloud.call('jobs', 'execute', name, '--async', *args)
        execution_name = execution['metadata']['name']
        import shlex
        query = ('resource.type="cloud_run_job" AND resource.labels.job_name="' + name
                 + '" AND labels."run.googleapis.com/execution_name"="' + execution_name + '"')
        entry = {'job': name, 'execution': execution_name, 'status': 'RUNNING',
                 'stage': self.result.get('stage'),
                 'image': task(self.old[name], True)['containers'][0]['image'],
                 'logging_command': 'gcloud logging read ' + shlex.quote(query) + ' --project=' + shlex.quote(self.cloud.project) + ' --limit=50 --format=json'}
        self.result.setdefault('executions', []).append(entry)
        self.save()
        running = True
        try:
            deadline = min(time.monotonic() + 600, self.deadline or float("inf"))
            while True:
                completed = next((c for c in execution.get('status', {}).get('conditions', [])
                                  if c.get('type') == 'Completed'), {})
                if completed.get('status') in ('True', 'False'):
                    running = False
                    entry['status'] = 'PASS' if completed['status'] == 'True' else 'FAILED'
                    if completed['status'] == 'False':
                        reason = completed.get('reason')
                        entry['error_code'] = reason if reason in {'NonZeroExitCode', 'ContainerMissing', 'DeadlineExceeded', 'Cancelled', 'ExecutionFailed'} else 'JOB_EXECUTION_FAILED'
                        entry['reason'] = 'Cloud Run Job execution failed; inspect structured application logs'
                    require(completed['status'] == 'True', 'Preparation Job failed; inspect execution ' + execution_name)
                    return execution
                require(time.monotonic() < deadline, 'Preparation Job timed out: ' + execution_name)
                time.sleep(2)
                execution = self.cloud.call('jobs', 'executions', 'describe', execution_name)
        except (Exception, KeyboardInterrupt):
            if running:
                self.cloud.deadline = None
                entry['status'] = 'CANCEL_REQUESTED'
                try:
                    self.cloud.call('jobs', 'executions', 'cancel', execution_name)
                    observed = self.cloud.call('jobs', 'executions', 'describe', execution_name)
                    require(any(c.get('type') == 'Completed' and c.get('status') in ('True', 'False')
                                for c in observed.get('status', {}).get('conditions', [])), 'Execution cancellation not confirmed')
                    entry['status'] = 'STOPPED'
                except Exception:
                    self.result['execution_cancel_unconfirmed'] = True
            raise
        finally:
            self.save()

    def database(self, command):
        entry = {'operation': command, 'status': 'STARTED'}
        self.preparation.append(entry)
        self.save()
        try:
            execution = self.execute(self.database_job, '--args=--import,tsx,server/storage/deployment-cli.ts,' + command)
            entry.update(status='PASS', execution=execution.get('metadata', {}).get('name'))
            if command == 'drain':
                entry['pending_counts'] = self.cloud.database_counts(entry['execution'])
                require(all(value == 0 for value in entry['pending_counts'].values()), 'DB drain evidence still reports pending work')
        except (Exception, KeyboardInterrupt):
            entry['status'] = 'FAILED_OR_UNKNOWN'
            raise
        finally:
            self.save()

    def idle_jobs(self, names=None):
        deadline = min(time.monotonic() + 300, self.deadline or float("inf"))
        while True:
            active = []
            for name in (names or JOBS):
                executions = self.cloud.call('jobs', 'executions', 'list', '--job=' + name)
                if not all(any(c.get('type') == 'Completed' and c.get('status') in ('True', 'False')
                               for c in execution.get('status', {}).get('conditions', []))
                           for execution in executions):
                    active.append(name)
            if not active:
                return
            require(time.monotonic() < deadline, 'Old Job executions still active: ' + ', '.join(active))
            time.sleep(2)

    def active_drain(self):
        self.deadline = time.monotonic() + self.drain_seconds
        self.cloud.deadline = self.deadline
        try:
            iteration = 0
            while time.monotonic() < self.deadline:
                iteration += 1
                self.result.setdefault('drain_iterations', []).append(iteration)
                self.execute('hermes-completion')
                self.execute('hermes-reconcile')
                # Scheduler RunJob is an explicit invocation, including while PAUSED.
                # The existing Scheduler owns both OIDC and its Secret-backed business header.
                self.scheduler('run', self.worker_scheduler)
                try:
                    self.database('drain')
                    return
                except Blocked:
                    require(time.monotonic() < self.deadline, 'Active drain budget exhausted')
            require(False, 'Active drain budget exhausted')
        except BaseException:
            self.deadline = self.cloud.deadline = None
            raise

    def cancel_executions(self):
        for name in [*JOBS, self.database_job, self.host_job]:
            for execution in self.cloud.call('jobs', 'executions', 'list', '--job=' + name):
                terminal = any(c.get('type') == 'Completed' and c.get('status') in ('True','False')
                               for c in execution.get('status', {}).get('conditions', []))
                if terminal:
                    continue
                identifier = execution['metadata']['name']
                self.cloud.call('jobs', 'executions', 'cancel', identifier)
                observed = self.cloud.call('jobs', 'executions', 'describe', identifier)
                if not any(c.get('type') == 'Completed' and c.get('status') in ('True','False')
                           for c in observed.get('status', {}).get('conditions', [])):
                    self.result['execution_cancel_unconfirmed'] = True
                    require(False, 'Execution cancellation not confirmed')

    def verify_templates(self):
        for name, original in self.old.items():
            job = name not in SERVICES
            current = self.cloud.call('jobs' if job else 'services', 'describe', name)
            require(config_hash(current, job) == config_hash(original, job), 'Concurrent template change: ' + name)

    def update_job(self, name, key):
        self.verify_templates()
        self.changed_jobs.append(name)
        self.save()
        image = self.manifest['images'][key]
        options = []
        expected = deepcopy(self.old[name])
        if name == 'hermes-completion':
            container = task(expected, True)['containers'][0]
            args = container.get('args', [])
            if '--once' in args:
                args[args.index('--once')] = '--drain'
            require(all('|' not in a for a in args), 'Unsupported Completion argument delimiter')
            options.append('--args=^|^' + '|'.join(args))
        if getattr(self, 'clean', False) and name in JOBS:
            expected = deepcopy(self.clean_expected[name])
            options.extend(self.service_options[name])
            if name == 'hermes-completion':
                container = task(expected, True)['containers'][0]
                from scripts.ci.completion_rollout import clean_completion_args
                container['args'] = clean_completion_args(container['args'])
                task(expected, True)['timeoutSeconds'] = max(300, int(task(expected, True).get('timeoutSeconds', 300)))
                task(expected, True)['maxRetries'] = 0
                options = [o for o in options if not o.startswith('--args=')]
                options.extend(['--args=^|^' + '|'.join(container['args']), '--task-timeout=' + str(task(expected, True)['timeoutSeconds']), '--max-retries=0'])
        if getattr(self, 'clean', False):
            hashes = self.result.get('approved_template_hashes', {}).get(name)
            if hashes is not None:
                hashes.append(config_hash(expected, True))
                self.save()
        self.cloud.call('jobs', 'update', name, '--image=' + image, *options)
        task(expected, True)['containers'][0]['image'] = image
        self.old[name] = expected
        current = self.cloud.call('jobs', 'describe', name)
        require(task(current, True)['containers'][0]['image'] == image, 'Job image read-back failed: ' + name)
        self.result.setdefault('intentional_template_changes', []).append({'job': name, 'args': task(expected, True)['containers'][0].get('args', [])})
        self.verify_templates()

    def stop_services(self):
        for name in SERVICES:
            self.cloud.call('services', 'update', name, '--scaling=0')

    def run(self):
        try:
            self.eligible()
            self.preflight()
            require(all(not tags(self.old[name]) for name in SERVICES), 'Remove historical revision tags before maintenance rollout')
            require(all(self.old[name].get('metadata', {}).get('annotations', {}).get('run.googleapis.com/scalingMode') != 'manual'
                        for name in SERVICES), 'Existing manual scaling requires operator recovery first')
            self.result['stage'] = 'INVENTORY'            
            self.inventory()
            self.result['stage'] = 'UNIFIED_PREFLIGHT'
            self.unified_preflight()
            self.result['stage'] = 'DATABASE_CHECK'
            for name, key in ((self.database_job, 'runtime_image'), (self.host_job, 'host_image')):
                self.update_job(name, key)
            self.database('check')  # Read-only; schema drift/unknown versions fail before maintenance.
            self.result['stage'] = 'MAINTENANCE'
            self.maintenance = True  # Record intent before any ambiguous cloud/database mutation.
            self.result['result'] = 'MAINTENANCE'
            self.save()
            self.database('fence')
            for name in self.schedulers:
                self.scheduler('pause', name)
            self.active_drain()
            self.queues.transition('pause')
            self.idle_jobs()
            self.stop_services()
            self.idle_jobs()
            self.database('seal')  # Wait for active shared consumer locks, then deny new delivery.
            self.database('drain')  # Recheck under the persistent consumer seal.
            self.deadline = self.cloud.deadline = None
            self.eligible()
            self.execute(self.host_job, '--update-env-vars=AGUI_APPLY_DATABASE_GRANTS=true')
            self.database('migrate')
            self.database('check')
            self.database('seal')  # Also installs the closed state on brand-new schemas.
            self.verify_templates()
            self.database('release')  # Atomic bootstrap/upgrade and activation, all old consumers stopped.
            self.result['stage'] = 'CANDIDATE_ROLLOUT'
            self.deploy_candidates()
            self.result['result'] = 'DEPLOYED'
            if getattr(self, 'deployment_state', None):
                self.deployment_state.finish()
        except (Exception, KeyboardInterrupt) as error:  # health: allow BLE001 -- sanitize cloud errors while containing maintenance failures
            self.deadline = self.cloud.deadline = None
            self.result.update(error_details(error))
            self.result['result'] = 'RECOVERY_REQUIRED' if self.maintenance else 'FAILED_SAFE'
            if self.maintenance:
                # SQL and/or pointer may already have committed. Never advertise image-only rollback.
                for operation in (lambda: self.database('seal'), lambda: self.queues.transition('pause'), self.stop_services, self.cancel_executions,
                                  *[lambda name=name: self.scheduler('pause', name) for name in self.schedulers]):
                    try:
                        operation()
                    except Exception:  # health: allow BLE001 -- retain containment status without exposing cloud credentials
                        self.result['containment_incomplete'] = True
            self.save()
            raise Blocked(self.result['result']) from None
        finally:
            self.save()

    def deploy_candidates(self):
        for name in SERVICES:
            image = self.manifest['images']['host_image' if name == 'hermes-host' else 'runtime_image']
            self.attempted_candidates.append(name)
            self.save()
            self.cloud.call('services', 'update', name, '--image=' + image, '--no-traffic',
                            '--tag=' + TAG, '--no-deploy-health-check', '--update-labels=ci-contract=' + self.contract,
                            *(self.host_options if name == 'hermes-host' else []),
                            *getattr(self, 'service_options', {}).get(name, []))
            if name == 'hermes-host':
                self.old[name] = self.host_expected
            if getattr(self, 'clean', False):
                self.old[name] = self.clean_expected[name]
            resource = self.cloud.call('services', 'describe', name)
            revision = resource['status']['latestCreatedRevisionName']
            self.candidates[name] = revision
            self.result['revisions'][name] = revision
            self.save()
            # Maintenance window: select the new revision before waking service instances.
            # Admission remains database-fenced until every service passes smoke.
            self.changed_traffic.append(name)
            self.save()
            self.cloud.call('services', 'update-traffic', name, '--to-revisions=' + revision + '=100')
            self.cloud.call('services', 'update', name, '--scaling=auto')
            resource = self.cloud.call('services', 'describe', name)
            require(traffic(resource) == {revision: 100}, 'Candidate traffic read-back failed')
            candidate = self.cloud.call('revisions', 'describe', revision)
            require(candidate['status']['imageDigest'] == image, 'Candidate digest mismatch')
            require(any(c.get('type') == 'Ready' and c.get('status') == 'True'
                        for c in candidate['status']['conditions']), 'Candidate readiness failed')
            url = next(t['url'] for t in resource['status']['traffic'] if t.get('tag') == TAG)
            self.cloud.smoke(url, resource['status']['url'], '/internal/bots' if name == 'hermes-host' else '/api/bots')
        for name in JOBS:
            self.update_job(name, 'host_image')
        for name in SERVICES:
            self.cloud.call('services', 'update-traffic', name, '--remove-tags=' + TAG)
            current = self.cloud.call('services', 'describe', name)
            require(not tags(current) and traffic(current) == {self.candidates[name]: 100}, 'Final traffic/tag read-back failed')
            self.cloud.smoke(current['status']['url'], current['status']['url'],
                             '/internal/bots' if name == 'hermes-host' else '/api/bots')
        self.cloud.smoke(self.old['hermes-host']['status']['url'], self.old['hermes-host']['status']['url'], '/internal/completions/process', method='POST')
        for name, key in (('hermes-host', 'completionFence'), ('hermes-worker', 'graphFence')):
            require(self.cloud.capabilities(self.old[name]['status']['url']).get(key) == 1, 'New consumer fence capability missing')
        if getattr(self, 'clean', False):
            self.database('verify-isolation')
        self.eligible()
        self.verify_templates()
        self.commit_active()
        self.database('resume')
        self.queues.transition('resume')
        for name in self.schedulers:
            if self.result.get('original_schedulers', {}).get(name, 'ENABLED') == 'ENABLED':
                self.scheduler('resume', name)
