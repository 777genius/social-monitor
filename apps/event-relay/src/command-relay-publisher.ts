import type { QueuePublisherPort } from '@social-monitor/platform-queue';
import { EXECUTE_READER_SUMMARY_JOB_COMMAND_TYPE } from '@social-monitor/summary/ports';

export const commandRelayPublisher = (publishers: {
  readonly monitoring: QueuePublisherPort;
  readonly delivery: QueuePublisherPort;
  readonly readerSummary: QueuePublisherPort;
}): QueuePublisherPort => ({
  publish: command => command.commandType === 'delivery.attempt.send'
    ? publishers.delivery.publish(command)
    : command.commandType === EXECUTE_READER_SUMMARY_JOB_COMMAND_TYPE
      ? publishers.readerSummary.publish(command)
      : publishers.monitoring.publish(command),
});

/** Resolve optional route configuration only when a matching command is dispatched. */
export const lazyQueuePublisher = (create: () => QueuePublisherPort): QueuePublisherPort => {
  let publisher: QueuePublisherPort | undefined;
  return { publish: command => { publisher ??= create(); return publisher.publish(command); } };
};
