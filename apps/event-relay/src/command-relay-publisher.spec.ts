import { commandRelayPublisher, lazyQueuePublisher } from './command-relay-publisher';
test('routes each persisted command to its owning publisher',async()=>{
 const monitoring={publish:jest.fn(async()=>undefined)},delivery={publish:jest.fn(async()=>undefined)},readerSummary={publish:jest.fn(async()=>undefined)};
 const relay=commandRelayPublisher({monitoring,delivery,readerSummary});
 const command={commandId:'TEST',commandType:'reader_summary.job.execute',schemaVersion:1,correlationId:'TEST',payload:{}};
 await relay.publish(command);expect(readerSummary.publish).toHaveBeenCalledWith(command);expect(monitoring.publish).not.toHaveBeenCalled();
 await relay.publish({...command,commandType:'delivery.attempt.send'});await relay.publish({...command,commandType:'ingestion.scan.execute'});
 expect(delivery.publish).toHaveBeenCalledTimes(1);expect(monitoring.publish).toHaveBeenCalledTimes(1);
});

test('missing optional summary config does not break other command routes',async()=>{const ok={publish:jest.fn(async()=>undefined)};const create=jest.fn(()=>{throw Error('TEST missing DLX')});const relay=commandRelayPublisher({monitoring:ok,delivery:ok,readerSummary:lazyQueuePublisher(create)});const cmd={commandId:'TEST',commandType:'ingestion.scan.execute',schemaVersion:1,correlationId:'TEST',payload:{}};await relay.publish(cmd);expect(create).not.toHaveBeenCalled();expect(()=>relay.publish({...cmd,commandType:'reader_summary.job.execute'})).toThrow('TEST missing DLX')});
