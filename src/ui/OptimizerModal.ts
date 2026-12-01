import { App, ButtonComponent, Modal, Notice, Setting } from 'obsidian';
import { buildSequences, computeLossForWeights, optimize, type OptimizerResult } from '../data/FsrsOptimizer';

type FSRSFlashcardsPlugin = import('../plugin/main').FSRSFlashcardsPlugin;
type ReviewSequences = ReturnType<typeof buildSequences>;

export class OptimizerModal extends Modal {
    private plugin: FSRSFlashcardsPlugin;
    private result: OptimizerResult | null = null;
    private isRunning = false;
    private currentWeights: readonly number[];

    private startButton: ButtonComponent | null = null;
    private statusEl: HTMLElement | null = null;
    private resultEl: HTMLElement | null = null;
    private actionsEl: HTMLElement | null = null;

    constructor(app: App, plugin: FSRSFlashcardsPlugin) {
        super(app);
        this.plugin = plugin;
        this.currentWeights = plugin.settings.fsrsParams.w;
    }

    onOpen() {
        this.contentEl.empty();
        this.titleEl.setText('FSRS 权重优化器');
        this.containerEl.addClass('fsrs-optimizer-modal');

        const reviewHistory = this.plugin.dataManager.getReviewHistory();
        const sequences = buildSequences(reviewHistory);
        const totalReviews = reviewHistory.length;
        const cardsWithHistory = sequences.length;
        const canRun = cardsWithHistory >= 5;
        const avgReviewsPerCard = cardsWithHistory > 0
            ? (totalReviews / cardsWithHistory).toFixed(1)
            : '0';

        const overviewEl = this.contentEl.createDiv({ cls: 'fsrs-optimizer-overview' });
        overviewEl.createEl('p', {
            text: `样本数据：${cardsWithHistory} 张卡片共 ${totalReviews} 次复习（平均每张 ${avgReviewsPerCard} 次）`,
        });
        overviewEl.createEl('p', {
            text: canRun
                ? '优化器会调整 19 个 FSRS 权重以匹配你的记忆规律，这可能需要几秒钟。'
                : '至少需要 5 张有复习记录的卡片才能进行优化。',
            cls: canRun ? '' : 'mod-warning',
        });

        const weightsContainer = this.contentEl.createDiv({ cls: 'fsrs-optimizer-weights' });
        weightsContainer.createEl('h4', { text: '当前权重' });
        this.renderWeightTable(weightsContainer, this.currentWeights);

        this.statusEl = this.contentEl.createDiv({ cls: 'fsrs-optimizer-status' });
        this.statusEl.hide();

        this.resultEl = this.contentEl.createDiv({ cls: 'fsrs-optimizer-result' });
        this.resultEl.hide();

        this.actionsEl = this.contentEl.createDiv({ cls: 'fsrs-optimizer-actions' });
        this.renderStartActions(canRun);
    }

    private renderWeightTable(container: HTMLElement, weights: readonly number[]) {
        const table = container.createEl('table', { cls: 'fsrs-optimizer-table' });
        const headerRow = table.createEl('tr');
        headerRow.createEl('th', { text: '序号' });
        headerRow.createEl('th', { text: '数值' });

        for (let i = 0; i < weights.length; i++) {
            const row = table.createEl('tr');
            row.createEl('td', { text: `w[${i}]` });
            row.createEl('td', { text: weights[i].toFixed(4) });
        }
    }

    private renderStartActions(canRun: boolean) {
        const actionsEl = this.actionsEl;
        if (!actionsEl) return;

        actionsEl.empty();
        new Setting(actionsEl)
            .addButton(btn => {
                this.startButton = btn;
                btn
                    .setButtonText('开始优化')
                    .setCta()
                    .setDisabled(!canRun)
                    .onClick(() => { void this.runOptimization(); });
            })
            .addButton(btn => btn
                .setButtonText('取消')
                .onClick(() => this.close()));
    }

    private renderResultActions() {
        const actionsEl = this.actionsEl;
        if (!actionsEl) return;

        actionsEl.empty();
        new Setting(actionsEl)
            .addButton(btn => btn
                .setButtonText('应用权重')
                .setCta()
                .onClick(async () => {
                    if (!this.result) return;
                    this.plugin.settings.fsrsParams.w = [...this.result.weights];
                    await this.plugin.saveSettings();
                    this.plugin.dataManager.updateFsrsParameters(this.plugin.settings.fsrsParams);
                    new Notice('优化后的 FSRS 权重已应用！');
                    this.close();
                }))
            .addButton(btn => btn
                .setButtonText('放弃')
                .onClick(() => this.close()));
    }

    private async runOptimization() {
        if (this.isRunning) return;

        const sequences = buildSequences(this.plugin.dataManager.getReviewHistory());
        if (sequences.length < 5) {
            new Notice('至少需要 5 张有复习记录的卡片才能进行优化');
            return;
        }

        this.isRunning = true;
        this.startButton?.setDisabled(true);
        this.statusEl?.show();
        this.statusEl?.removeClass('mod-warning');
        this.statusEl?.addClass('fsrs-optimizer-status-running');
        this.statusEl?.setText('正在运行优化……');

        await new Promise(resolve => window.setTimeout(resolve, 50));

        const { request_retention, maximum_interval } = this.plugin.settings.fsrsParams;

        try {
            this.result = optimize(sequences, this.currentWeights, request_retention, maximum_interval, {
                populationSize: 20,
                generations: 30,
                mutationRate: 0.8,
                gamma: 0.01,
                onProgress: (r: OptimizerResult) => {
                    this.statusEl?.setText(`第 ${r.epoch}/30 轮 — 损失值：${r.loss.toFixed(4)}`);
                },
            });

            this.showResults(sequences);
        } catch (error) {
            this.statusEl?.removeClass('fsrs-optimizer-status-running');
            this.statusEl?.addClass('mod-warning');
            this.statusEl?.setText(`优化失败：${error}`);
            this.startButton?.setDisabled(false);
        } finally {
            this.isRunning = false;
        }
    }

    private showResults(sequences: ReviewSequences) {
        if (!this.result || !this.resultEl || !this.statusEl) return;

        this.statusEl.removeClass('fsrs-optimizer-status-running');
        this.statusEl.setText(`完成！最终损失值：${this.result.loss.toFixed(4)}`);

        this.resultEl.empty();
        this.resultEl.show();

        this.resultEl.createEl('h4', { text: '优化后的权重' });
        this.renderWeightTable(this.resultEl, this.result.weights);

        const { request_retention, maximum_interval } = this.plugin.settings.fsrsParams;
        const currentLoss = computeLossForWeights([...this.currentWeights], sequences, request_retention, maximum_interval, 0.01);

        if (Number.isFinite(currentLoss) && currentLoss > 0) {
            const comparisonContainer = this.resultEl.createDiv({ cls: 'fsrs-optimizer-comparison' });
            comparisonContainer.createEl('h4', { text: '对比' });
            comparisonContainer.createEl('p', {
                text: `当前权重的损失值：${currentLoss.toFixed(4)} → 优化后：${this.result.loss.toFixed(4)}`,
            });
            const improvement = (currentLoss - this.result.loss) / currentLoss * 100;
            comparisonContainer.createEl('p', {
                text: `改善幅度：${improvement.toFixed(1)}%`,
                cls: improvement > 0 ? 'fsrs-optimizer-positive' : '',
            });
        }

        this.renderResultActions();
        this.resultEl.scrollIntoView({ block: 'nearest' });
    }

    onClose() {
        this.contentEl.empty();
    }
}
