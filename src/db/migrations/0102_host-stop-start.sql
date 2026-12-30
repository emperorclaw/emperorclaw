ALTER TABLE "runtime_host_jobs" DROP CONSTRAINT IF EXISTS "runtime_host_jobs_command_check";--> statement-breakpoint
ALTER TABLE "runtime_host_jobs" ADD CONSTRAINT "runtime_host_jobs_command_check" CHECK ("runtime_host_jobs"."command" IN ('provision_agent', 'update_runtime', 'restart_agent', 'stop_agent', 'start_agent', 'remove_agent', 'rotate_agent_token', 'refresh_inventory', 'disconnect'));
