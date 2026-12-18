import {settlePrediction} from './reconstruct-core.js?v=24';
import {supportReport} from './reconstruct-layout.js?v=24';
import {analysePhoto, fitPhoto} from './photo-match.js?v=24';

self.onmessage = ({data}) => {
  try {
    let result;
    if (data.task==='detect') {
      result=analysePhoto(data.image,data.quads,data.heads,data.side,data.height);
    } else if (data.task==='photo') {
      result=fitPhoto(data.head,data.hits,data.mirror,data.height);
    } else {
      const boxes=settlePrediction(data.head.boxes);
      result={boxes,...supportReport(boxes)};
    }
    self.postMessage({result});
  } catch (error) {
    self.postMessage({error:error.message || String(error)});
  }
};
