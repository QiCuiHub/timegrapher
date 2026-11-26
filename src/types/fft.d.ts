declare module 'fft.js' {
  export default class FFT {
    readonly size: number;
    constructor(size: number);
    createComplexArray(): number[];
    toComplexArray(input: ArrayLike<number>, storage?: number[] | Float64Array): number[] | Float64Array;
    fromComplexArray(complex: ArrayLike<number>, storage?: number[] | Float64Array): number[] | Float64Array;
    completeSpectrum(spectrum: number[] | Float64Array): void;
    transform(out: number[] | Float64Array, data: ArrayLike<number>): void;
    realTransform(out: number[] | Float64Array, data: ArrayLike<number>): void;
    inverseTransform(out: number[] | Float64Array, data: ArrayLike<number>): void;
  }
}
