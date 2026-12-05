import {expect, it} from 'vitest'
import {classifyDeliveryPaneRefusal as classify} from '../web/delivery-refusal-banner.js'
const banner="This content can't be shown"
it('does not close an outer quoted wrapper at an inner matching close',()=>{
  expect(classify(`<untrusted>\n<untrusted>quoted</untrusted>\n${banner}\n</untrusted>`)).toBe(false)
})
it('permits a genuine banner after the whole nested wrapper closes',()=>{
  expect(classify(`<untrusted>\n<untrusted>quoted</untrusted>\n</untrusted>\n${banner}`)).toBe(true)
})
