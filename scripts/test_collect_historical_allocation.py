import unittest
import importlib.util
import pathlib
spec = importlib.util.spec_from_file_location('collector', pathlib.Path(__file__).with_name('collect-historical-allocation.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
neutral_request, task_group, collect = module.neutral_request, module.task_group, module.collect


class HistoricalCorpusTests(unittest.TestCase):
    def test_staffing_wrappers_removed_without_removing_business_numbers(self):
        task = '实现8个模块。A用6分钟、B用9分钟，解释13分钟墙钟。'
        for wrapper in ['本次8Worker对照：拆8支', '本次是4 Worker粒度对照。',
                        '本次单Agent对照，不分工', '本次是单Agent对照，不分工',
                        '本次固定2人', '请根据本轮工作量决定直接完成或拆分']:
            self.assertEqual(neutral_request(task+'\n'+wrapper), task)

    def test_dedup_and_blinding(self):
        corpus = collect()
        self.assertEqual(len(corpus['rows']), len({r['runId'] for r in corpus['rows']}))
        for packet in corpus['packets']:
            blind = packet['blind']
            self.assertEqual(set(blind), {'packetId','request','preExecutionMaterials','materialStatus'})
            self.assertNotRegex(blind['request'], r'本次(?:是)?\d+\s*Worker|本次(?:是)?单Agent|恰好提交\d+个独立分支')
        self.assertEqual(task_group('requirements', 'feature-packaging'), 'feature-packaging')

    def test_worker_count_not_inferred_from_requested_width(self):
        self.assertEqual(module.outcome({'arm':'codex-single','width':4}, {})['actualWorkers'], 1)
        self.assertIsNone(module.outcome({'width':4}, {})['actualWorkers'])
        self.assertEqual(module.outcome({}, {'parallel':{'jobs':[{'id':'a'},{'id':'b'}]}})['actualWorkers'], 2)


if __name__ == '__main__':
    unittest.main()
