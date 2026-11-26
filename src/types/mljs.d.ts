declare module 'ml-array-mean' {
  export default function mean(input: ArrayLike<number>): number;
}

declare module 'ml-array-standard-deviation' {
  export interface StandardDeviationOptions {
    unbiased?: boolean;
    mean?: number;
  }
  export default function standardDeviation(input: ArrayLike<number>, options?: StandardDeviationOptions): number;
}

declare module 'ml-array-min' {
  export interface MinOptions {
    fromIndex?: number;
    toIndex?: number;
  }
  export default function min(input: ArrayLike<number>, options?: MinOptions): number;
}

declare module 'ml-array-max' {
  export interface MaxOptions {
    fromIndex?: number;
    toIndex?: number;
  }
  export default function max(input: ArrayLike<number>, options?: MaxOptions): number;
}
