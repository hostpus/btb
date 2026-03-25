// ============================================================
// ml-filter.mjs — Machine Learning Signal Filter
// Lightweight gradient-boosted decision stump classifier that
// scores incoming signals based on historical feature→outcome
// data. No external ML dependencies — pure JS implementation.
//
// Features used:
//   - RSI at signal time
//   - Volume ratio (volume / avgVolume)
//   - ATR percentile (volatility context)
//   - Regime (trending=1, ranging=0, volatile=0.5)
//   - Bid/ask imbalance
//   - Time-of-day (hour, normalized)
//   - Signal confidence
//
// Trains incrementally on trade outcomes (P&L > 0 = positive).
// ============================================================

import logger from './logger.mjs';

/**
 * A single decision stump (weak learner).
 */
class DecisionStump {
    constructor(featureIndex, threshold, leftValue, rightValue) {
        this.featureIndex = featureIndex;
        this.threshold = threshold;
        this.leftValue = leftValue;   // prediction if feature <= threshold
        this.rightValue = rightValue;  // prediction if feature > threshold
    }

    predict(features) {
        return features[this.featureIndex] <= this.threshold
            ? this.leftValue : this.rightValue;
    }
}

/**
 * Gradient-boosted ensemble of decision stumps.
 */
export class GradientBoostedClassifier {
    /**
     * @param {number} numStumps    - Number of weak learners (default 20)
     * @param {number} learningRate - Shrinkage factor (default 0.1)
     */
    constructor(numStumps = 20, learningRate = 0.1) {
        this.numStumps = numStumps;
        this.learningRate = learningRate;
        /** @type {DecisionStump[]} */
        this.stumps = [];
        this.basePrediction = 0;
        this.isTrained = false;
    }

    /**
     * Train on labeled data.
     * @param {number[][]} X - Feature matrix (rows = samples, cols = features)
     * @param {number[]}   y - Labels (1 = positive, -1 = negative)
     */
    train(X, y) {
        if (X.length < 10) return; // Need minimum data

        this.basePrediction = y.reduce((s, v) => s + v, 0) / y.length;
        this.stumps = [];

        // Current predictions and residuals
        const predictions = Array(y.length).fill(this.basePrediction);
        const numFeatures = X[0].length;

        for (let s = 0; s < this.numStumps; s++) {
            // Compute residuals (pseudo-residuals for log-loss)
            const residuals = y.map((yi, i) => yi - predictions[i]);

            // Find best stump
            let bestStump = null;
            let bestError = Infinity;

            for (let f = 0; f < numFeatures; f++) {
                // Get unique thresholds
                const values = [...new Set(X.map(row => row[f]))].sort((a, b) => a - b);
                const thresholds = [];
                for (let i = 0; i < values.length - 1; i++) {
                    thresholds.push((values[i] + values[i + 1]) / 2);
                }

                for (const threshold of thresholds) {
                    let leftSum = 0, leftCount = 0;
                    let rightSum = 0, rightCount = 0;

                    for (let i = 0; i < X.length; i++) {
                        if (X[i][f] <= threshold) {
                            leftSum += residuals[i];
                            leftCount++;
                        } else {
                            rightSum += residuals[i];
                            rightCount++;
                        }
                    }

                    const leftVal = leftCount > 0 ? leftSum / leftCount : 0;
                    const rightVal = rightCount > 0 ? rightSum / rightCount : 0;

                    // Calculate error
                    let error = 0;
                    for (let i = 0; i < X.length; i++) {
                        const pred = X[i][f] <= threshold ? leftVal : rightVal;
                        error += (residuals[i] - pred) ** 2;
                    }

                    if (error < bestError) {
                        bestError = error;
                        bestStump = new DecisionStump(f, threshold, leftVal, rightVal);
                    }
                }
            }

            if (!bestStump) break;

            this.stumps.push(bestStump);

            // Update predictions
            for (let i = 0; i < X.length; i++) {
                predictions[i] += this.learningRate * bestStump.predict(X[i]);
            }
        }

        this.isTrained = true;
    }

    /**
     * Predict score for a single sample (higher = more likely positive).
     * @param {number[]} features
     * @returns {number} Score (roughly -1 to 1)
     */
    predict(features) {
        if (!this.isTrained) return 0;
        let score = this.basePrediction;
        for (const stump of this.stumps) {
            score += this.learningRate * stump.predict(features);
        }
        return score;
    }

    /**
     * Convert score to probability (sigmoid).
     * @param {number[]} features
     * @returns {number} 0-1 probability
     */
    predictProbability(features) {
        const score = this.predict(features);
        return 1 / (1 + Math.exp(-score));
    }

    /**
     * Serialize model for persistence.
     */
    serialize() {
        return {
            basePrediction: this.basePrediction,
            learningRate: this.learningRate,
            isTrained: this.isTrained,
            stumps: this.stumps.map(s => ({
                featureIndex: s.featureIndex,
                threshold: s.threshold,
                leftValue: s.leftValue,
                rightValue: s.rightValue,
            })),
        };
    }

    /**
     * Restore from serialized data.
     */
    static restore(data) {
        const clf = new GradientBoostedClassifier(data.stumps?.length ?? 20, data.learningRate ?? 0.1);
        clf.basePrediction = data.basePrediction ?? 0;
        clf.isTrained = data.isTrained ?? false;
        clf.stumps = (data.stumps ?? []).map(s =>
            new DecisionStump(s.featureIndex, s.threshold, s.leftValue, s.rightValue)
        );
        return clf;
    }
}

// ============================================================
// Signal Filter Wrapper
// ============================================================

const FEATURE_NAMES = ['rsi', 'volumeRatio', 'atrPctl', 'regime', 'imbalance', 'hourNorm', 'confidence'];

/**
 * ML-based signal quality filter.
 */
export class MLSignalFilter {
    /**
     * @param {object} opts
     * @param {number} opts.minScore        - Score threshold to pass (default 0.5)
     * @param {number} opts.minTrainingSamples - Training data min (default 30)
     * @param {number} opts.retrainEvery    - Retrain after N new outcomes (default 20)
     */
    constructor(opts = {}) {
        this.minScore = opts.minScore ?? 0.5;
        this.minTrainingSamples = opts.minTrainingSamples ?? 30;
        this.retrainEvery = opts.retrainEvery ?? 20;

        this.classifier = new GradientBoostedClassifier(20, 0.1);

        /** @type {Array<{features: number[], outcome: number}>} */
        this._trainingData = [];
        this._pendingSignals = new Map(); // signalId → features
        this._newOutcomes = 0;

        logger.info({ minScore: this.minScore, minSamples: this.minTrainingSamples },
            '🧠 ML signal filter initialized');
    }

    /**
     * Extract features from a signal + context.
     * @returns {number[]}
     */
    extractFeatures(signal, context = {}) {
        const hour = new Date(signal.timestamp || Date.now()).getUTCHours();
        return [
            signal.rsi ?? 50,                                        // RSI
            signal.avgVolume > 0 ? (signal.volume / signal.avgVolume) : 1, // Volume ratio
            context.atrPercentile ?? 50,                             // ATR percentile
            context.regime === 'TRENDING_UP' || context.regime === 'TRENDING_DOWN' ? 1
                : context.regime === 'VOLATILE' ? 0.5 : 0,            // Regime
            context.bidAskImbalance ?? 1,                            // Order book imbalance
            hour / 24,                                               // Hour normalized
            signal.confidence ?? 0.5,                                // Signal confidence
        ];
    }

    /**
     * Score an incoming signal.
     * @param {object} signal
     * @param {object} context - { regime, bidAskImbalance, atrPercentile }
     * @returns {{ score: number, probability: number, allowed: boolean, reason: string }}
     */
    score(signal, context = {}) {
        const features = this.extractFeatures(signal, context);

        if (!this.classifier.isTrained || this._trainingData.length < this.minTrainingSamples) {
            // Not enough data — pass everything through
            const signalId = `${signal.symbol}-${signal.timestamp}`;
            this._pendingSignals.set(signalId, features);
            return {
                score: 0.5,
                probability: 0.5,
                allowed: true,
                reason: `Collecting data (${this._trainingData.length}/${this.minTrainingSamples} samples)`,
            };
        }

        const probability = this.classifier.predictProbability(features);
        const allowed = probability >= this.minScore;

        const signalId = `${signal.symbol}-${signal.timestamp}`;
        this._pendingSignals.set(signalId, features);

        return {
            score: parseFloat(probability.toFixed(3)),
            probability: parseFloat(probability.toFixed(3)),
            allowed,
            reason: allowed
                ? `ML approved (score=${probability.toFixed(2)})`
                : `ML rejected (score=${probability.toFixed(2)} < ${this.minScore})`,
        };
    }

    /**
     * Record the outcome of a trade for training.
     * @param {string} signalId - 'SYMBOL-timestamp'
     * @param {number} pnl      - Trade P&L
     */
    recordOutcome(signalId, pnl) {
        const features = this._pendingSignals.get(signalId);
        if (!features) return;

        this._trainingData.push({
            features,
            outcome: pnl > 0 ? 1 : -1,
        });

        this._pendingSignals.delete(signalId);
        this._newOutcomes++;

        // Keep training set bounded
        if (this._trainingData.length > 500) {
            this._trainingData = this._trainingData.slice(-300);
        }

        // Retrain periodically
        if (this._newOutcomes >= this.retrainEvery && this._trainingData.length >= this.minTrainingSamples) {
            this._retrain();
            this._newOutcomes = 0;
        }
    }

    /**
     * Retrain the classifier on collected data.
     */
    _retrain() {
        const X = this._trainingData.map(d => d.features);
        const y = this._trainingData.map(d => d.outcome);
        this.classifier.train(X, y);
        logger.info({
            samples: X.length,
            stumps: this.classifier.stumps.length,
        }, '🧠 ML model retrained');
    }

    /**
     * Get model stats.
     */
    getStats() {
        return {
            trainingSamples: this._trainingData.length,
            isTrained: this.classifier.isTrained,
            pendingOutcomes: this._pendingSignals.size,
            stumps: this.classifier.stumps.length,
        };
    }

    /**
     * Serialize for persistence.
     */
    serialize() {
        return {
            trainingData: this._trainingData.slice(-200),
            model: this.classifier.serialize(),
        };
    }

    /**
     * Restore from persisted data.
     */
    static restore(data, opts = {}) {
        const filter = new MLSignalFilter(opts);
        filter._trainingData = data.trainingData ?? [];
        if (data.model) {
            filter.classifier = GradientBoostedClassifier.restore(data.model);
        }
        return filter;
    }
}
