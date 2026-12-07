// Thin web-worker dispatcher. All parsing lives in `app/lib/workbookParsers.ts`
// so the browser upload, the server-side upload routes, and the local folder
// watcher (`scripts/excel-watch.ts`) share one implementation that can't drift.
import {
  parseDllWorkbook,
  parseNavWorkbook,
  parseStrategyWorkbook,
  parseHybridStrategyWorkbook,
  parseMaxUpsideDownsideWorkbook,
  parsePositionWorkbook,
  parseNiftyOhlcWorkbook,
} from '../lib/workbookParsers';

self.addEventListener('message', (event) => {
  const { type, arrayBuffer } = event.data;

  try {
    switch (type) {
      case 'parse_dll':
        self.postMessage({ success: true, data: parseDllWorkbook(arrayBuffer) });
        return;
      case 'parse_nav':
        self.postMessage({ success: true, data: parseNavWorkbook(arrayBuffer) });
        return;
      case 'parse_strategy':
        self.postMessage({ success: true, data: parseStrategyWorkbook(arrayBuffer) });
        return;
      case 'parse_hybrid_strategy':
        self.postMessage({ success: true, data: parseHybridStrategyWorkbook(arrayBuffer) });
        return;
      case 'parse_max_upside_downside':
        self.postMessage({ success: true, data: parseMaxUpsideDownsideWorkbook(arrayBuffer) });
        return;
      case 'parse_position':
        self.postMessage({ success: true, data: parsePositionWorkbook(arrayBuffer) });
        return;
      case 'parse_nifty_ohlc':
        self.postMessage({ success: true, data: parseNiftyOhlcWorkbook(arrayBuffer) });
        return;
      default:
        throw new Error(`Unknown worker job type: ${type}`);
    }
  } catch (error: unknown) {
    self.postMessage({
      success: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
