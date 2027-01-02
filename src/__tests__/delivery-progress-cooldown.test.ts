import {expect, it, vi} from 'vitest'
import {DeliveryProgressWatcher} from '../web/delivery-progress-watch.js'
it('retains the recipient cooldown after the watched message expires',async()=>{
  vi.useFakeTimers();vi.setSystemTime(0)
  const notify=vi.fn()
  const deps={now:()=>Date.now(),read:async()=>({pending:true,ownAlert:false,progress:'model-refusal' as const,lastTurnActivityMs:null}),pane:async()=>({state:'idle' as const,text:null,turnInFlight:false}),children:async()=>null,leader:()=> 'lead',notify}
  const watcher=new DeliveryProgressWatcher(deps,{graceMs:1000,cooldownMs:60000,pollMs:1000,maxAgeMs:2000,maxAgents:2,maxMessages:2})
  try{
    watcher.schedule({agent:'alpha',msgId:1,sentAtMs:0,local:true})
    await vi.advanceTimersByTimeAsync(2000);expect(notify).toHaveBeenCalledTimes(1)
    watcher.schedule({agent:'alpha',msgId:2,sentAtMs:2000,local:true})
    await vi.advanceTimersByTimeAsync(1000)
    expect(notify).toHaveBeenCalledTimes(1)
  }finally{watcher.dispose();vi.useRealTimers()}
})
