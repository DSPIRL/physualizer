import { Analyzer } from "./analyzer";
import type { AnalysisRequest } from "./protocol";

const analyzer = new Analyzer();

self.onmessage = (event: MessageEvent<AnalysisRequest>) => {
  const output = analyzer.handle(event.data);
  if (output) self.postMessage(output.result, output.transfer);
};
