import parcelWorker from '../parcel-worker.mjs';

export function GET(request) {
  return parcelWorker.fetch(request, process.env);
}

export function OPTIONS(request) {
  return parcelWorker.fetch(request, process.env);
}
