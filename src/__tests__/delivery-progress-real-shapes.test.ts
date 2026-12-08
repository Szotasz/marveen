import {expect, it} from 'vitest'
import {classifyDeliveryProgress as classify} from '../web/delivery-progress-evidence.js'
const sent=Date.parse('2026-12-03T12:00:00Z')
const row=(type:string,extra:object)=>JSON.stringify({type,timestamp:new Date(sent).toISOString(),...extra})
const queued=row('attachment',{attachment:{type:'queued_command',prompt:'[msg_id:42]'}})
const user=row('user',{message:{content:'[msg_id:42]'}})
it('anchors the runtime attachment row, without requiring a user wrapper',()=>{
  expect(classify([queued],'claude',42,sent)).toBe('waiting')
})
it('counts genuine activity after the runtime attachment',()=>{
  const assistant=row('assistant',{message:{content:[{type:'text',text:'Checking now.'}]}})
  expect(classify([queued,assistant],'claude',42,sent)).toBe('progress')
})
it('recognizes the content-unavailable assistant phrase case insensitively',()=>{
  const assistant=row('assistant',{message:{content:[{type:'text',text:"this content can't be shown"}]}})
  expect(classify([user,assistant],'claude',42,sent)).toBe('model-refusal')
})
