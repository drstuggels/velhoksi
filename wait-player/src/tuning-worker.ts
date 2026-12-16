import { estimateTuning } from './tuning';
self.onmessage = event => self.postMessage(estimateTuning(event.data));
