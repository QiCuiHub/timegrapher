declare module 'kalman-filter' {
  export interface StateOptions {
    mean: number[][];
    covariance: number[][];
    index?: number;
  }

  export interface DetailedMahalanobis {
    diff: number[][];
    covarianceInvert: number[][];
    value: number;
  }

  export class State {
    mean: number[][];
    covariance: number[][];
    index?: number;

    constructor(options: StateOptions);

    check(options?: { dimension?: number | null; title?: string | null; eigen?: boolean }): void;

    static check(
      state: State,
      options?: {
        dimension?: number | null;
        title?: string | null;
        eigen?: boolean;
      },
    ): void;

    static matMul(options: { state: State; matrix: number[][] }): State;

    subState(obsIndexes: number[]): State;

    rawDetailedMahalanobis(point: number[][]): DetailedMahalanobis;

    detailedMahalanobis(options: { kf: KalmanFilter; observation: number[] | number[][]; obsIndexes?: number[] }): DetailedMahalanobis;

    mahalanobis(options: { kf: KalmanFilter; observation: number[] | number[][]; obsIndexes?: number[] }): number;

    obsBhattacharyya(options: { kf: KalmanFilter; state: State; obsIndexes?: number[] }): number;

    bhattacharyya(otherState: State): number;
  }

  export interface DynamicConfig {
    name?: string;
    dimension?: number;
    init?: {
      mean: number[][];
      covariance: number | number[] | number[][];
      index?: number;
    };
    constant?: (opts: Record<string, unknown>) => number[][];
    fn?: (opts: Record<string, unknown>) => number[][];
    transition?: number[][] | ((opts: Record<string, unknown>) => number[][]);
    covariance?: number | number[] | number[][] | ((opts: Record<string, unknown>) => number[][]);
    [key: string]: unknown;
  }

  export interface ObservationConfig {
    name?: string;
    dimension?: number;
    sensorDimension?: number;
    fn?: (opts: Record<string, unknown>) => number[][];
    stateProjection?: number[][] | ((opts: Record<string, unknown>) => number[][]);
    observedProjection?: number[][];
    covariance?: number | number[] | number[][] | ((opts: Record<string, unknown>) => number[][]);
    [key: string]: unknown;
  }

  export interface KalmanFilterOptions {
    dynamic?: string | DynamicConfig;
    observation?: number | string | ObservationConfig;
    logger?: {
      info?: (...args: unknown[]) => void;
      debug?: (...args: unknown[]) => void;
      warn?: (...args: unknown[]) => void;
      error?: (...args: unknown[]) => void;
    };
  }

  export class KalmanFilter {
    dynamic: DynamicConfig;
    observation: ObservationConfig;

    constructor(options?: KalmanFilterOptions);

    getInitState(): State;

    getPredictedCovariance(options?: { previousCorrected?: State; index?: number; [key: string]: unknown }): number[][];

    predict(options?: { previousCorrected?: State; index?: number; [key: string]: unknown }): State;

    getGain(options: { predicted: State; stateProjection?: number[][]; [key: string]: unknown }): number[][];

    getCorrectedCovariance(options: {
      predicted: State;
      optimalKalmanGain?: number[][];
      stateProjection?: number[][];
      [key: string]: unknown;
    }): number[][];

    correct(options: { predicted: State; observation: number | Array<number | null> | number[][]; [key: string]: unknown }): State;

    filter(options: { previousCorrected?: State; observation: number | Array<number | null> | number[][]; [key: string]: unknown }): State;

    filterAll(observations: Array<number | Array<number | null> | number[][]>): number[][];

    asymptoticStateCovariance(options?: { limitIterations?: number; tolerance?: number }): number[][];

    asymptoticGain(options?: { tolerance?: number }): number[][];
  }

  export function getCovariance(options: { measures: number[][]; averages: number[][] }): number[][];

  export function checkCovariance(options: { covariance: number[][]; eigen?: boolean }, title?: string): void;

  export function correlationToCovariance(options: { correlation: number[][]; variance: number[] }): number[][];

  export function covarianceToCorrelation(covariance: number[][]): {
    correlation: number[][];
    variance: number[];
  };

  export function projectObservation(options: {
    observation: number[];
    obsIndexes: number[];
    selectedStateProjection: number[][];
    invertSelectedStateProjection?: number[][];
  }): number[];

  export interface KalmanFilterModule {
    KalmanFilter: typeof KalmanFilter;
    State: typeof State;
    getCovariance: typeof getCovariance;
    checkCovariance: typeof checkCovariance;
    correlationToCovariance: typeof correlationToCovariance;
    covarianceToCorrelation: typeof covarianceToCorrelation;
    projectObservation: typeof projectObservation;
  }

  const kalmanFilterPkg: KalmanFilterModule;
  export default kalmanFilterPkg;
}
