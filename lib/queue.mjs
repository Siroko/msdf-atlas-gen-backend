export class QueueFullError extends Error {
  constructor(message = 'Server busy, please try again later.') {
    super(message);
    this.name = 'QueueFullError';
    this.statusCode = 503;
  }
}

export class JobQueue {
  constructor({ concurrency = 1, maxQueueSize = 4 } = {}) {
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new RangeError('concurrency must be a positive integer');
    }
    if (!Number.isInteger(maxQueueSize) || maxQueueSize < 0) {
      throw new RangeError('maxQueueSize must be a non-negative integer');
    }
    this.concurrency = concurrency;
    this.maxQueueSize = maxQueueSize;
    this.active = 0;
    this.pending = [];
  }

  isFull() {
    return this.active >= this.concurrency && this.pending.length >= this.maxQueueSize;
  }

  stats() {
    return {
      active: this.active,
      queued: this.pending.length,
      concurrency: this.concurrency,
      maxQueueSize: this.maxQueueSize,
    };
  }

  enqueue(taskFn) {
    if (this.active < this.concurrency) {
      return this._run(taskFn);
    }
    if (this.pending.length >= this.maxQueueSize) {
      return Promise.reject(new QueueFullError());
    }
    return new Promise((resolve, reject) => {
      this.pending.push({ taskFn, resolve, reject });
    });
  }

  _run(taskFn) {
    this.active += 1;
    let promise;
    try {
      promise = Promise.resolve().then(() => taskFn());
    } catch (err) {
      promise = Promise.reject(err);
    }
    return promise.finally(() => {
      this.active -= 1;
      this._drain();
    });
  }

  _drain() {
    while (this.active < this.concurrency && this.pending.length > 0) {
      const next = this.pending.shift();
      this._run(next.taskFn).then(next.resolve, next.reject);
    }
  }
}
