import importlib.util
import pathlib
import unittest


def load(file):
    spec=importlib.util.spec_from_file_location(file,pathlib.Path(__file__).with_name(file+'.py'))
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module


analysis=load('analyze-historical-grading')
real=load('collect-real-allocation')


class AnalysisTests(unittest.TestCase):
    def test_network_and_capacity_not_ability_failure(self):
        self.assertEqual(analysis.error_category('MODEL_HEADERS_TIMEOUT 请求超时'), 'transport-or-api-symptom')
        self.assertEqual(analysis.error_category('当前请求超过上下文容量'), 'context-or-compaction')
        self.assertEqual(analysis.error_category('incorrect algorithm'), 'unclassified-needs-case-study')

    def test_quality_time_token_tradeoff_has_no_universal_winner(self):
        slow={'qualityRate':1,'seconds':100,'tokens':10}
        fast={'qualityRate':1,'seconds':50,'tokens':100}
        self.assertFalse(analysis.dominate(slow,fast));self.assertFalse(analysis.dominate(fast,slow))
        failed={'qualityRate':0,'seconds':5,'tokens':1}
        self.assertFalse(analysis.dominate(failed,fast))

    def test_closed_intervals_measure_overlap_not_sum_or_job_total(self):
        def job(a,b):return {'startedAt':f'2026-11-01T00:00:{a:02}Z','finishedAt':f'2026-11-01T00:00:{b:02}Z'}
        self.assertEqual(real.measured_overlap([job(0,10),job(0,5),job(5,10)])['peakClosedJobIntervals'],2)
        self.assertEqual(real.measured_overlap([job(0,5),job(5,10)])['peakClosedJobIntervals'],1)


if __name__=='__main__':unittest.main()
