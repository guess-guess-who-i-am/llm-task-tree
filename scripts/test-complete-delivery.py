import base64
import importlib.util
from pathlib import Path
import unittest

spec=importlib.util.spec_from_file_location('delivery',Path(__file__).with_name('build-complete-delivery.py'))
delivery=importlib.util.module_from_spec(spec);spec.loader.exec_module(delivery)

class RedactionTests(unittest.TestCase):
    def test_plain_and_hex_encoded_values(self):
        value='fixture-not-a-real-credential'
        source=b'prefix '+value.encode()+b' '+value.encode().hex().encode()
        result=delivery.redact_bytes(source,{value})
        self.assertNotIn(value.encode(),result)
        self.assertNotIn(value.encode().hex().encode(),result)

    def test_embedded_base64_value_is_reencoded(self):
        value='fixture-not-a-real-credential'
        raw=b'header:'+value.encode()+b':suffix'
        token=base64.b64encode(raw)
        result=delivery.redact_encoded(b'outside '+token+b' outside',{value})
        self.assertIn(b'outside ',result)
        decoded=base64.b64decode(result.split()[1])
        self.assertNotIn(value.encode(),decoded)
        self.assertIn(b'header:',decoded)
        self.assertIn(b':suffix',decoded)

if __name__=='__main__':unittest.main()
