select cron.unschedule(jobid)
from cron.job
where jobname = 'krikbuzz-demo-ball';

select cron.schedule(
  'krikbuzz-demo-ball',
  '*/3 * * * * *',
  'select public.simulate_demo_ball();'
);
