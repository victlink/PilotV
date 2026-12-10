"""语音上传目录清理的行为测试。

为什么值得单测：句级实时转写会**每句话**往 voice/uploads 放一个文件，
清理逻辑一旦写错就是"删了不该删的"或"一个都不删"。前者比磁盘长满更糟，
所以这里把三件事钉死：保留最近的、只认自己生成的文件名、出错不抛。
"""
import importlib
import os
import sys
import tempfile
import time
import unittest
import uuid

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


class PruneVoiceUploadsTest(unittest.TestCase):
    def setUp(self):
        self.ac = importlib.import_module("artifacts_console")
        self.dir = tempfile.TemporaryDirectory()
        self.root = self.dir.name

    def tearDown(self):
        self.dir.cleanup()

    def _make(self, mtime: float, ext: str = ".wav") -> str:
        """造一个和 _read_voice_upload 同款名字的文件（12 位 hex 前缀）。"""
        path = os.path.join(self.root, f"{uuid.uuid4().hex[:12]}-room{ext}")
        with open(path, "wb") as fh:
            fh.write(b"RIFF")
        os.utime(path, (mtime, mtime))
        return path

    def test_keeps_newest_and_removes_rest(self):
        paths = [self._make(1000 + i) for i in range(6)]
        removed = self.ac._prune_voice_uploads(self.root, keep=2)
        self.assertEqual(removed, 4)
        left = set(os.listdir(self.root))
        # 最新的两个（mtime 最大）必须还在
        for path in paths[-2:]:
            self.assertIn(os.path.basename(path), left)
        self.assertEqual(len(left), 2)

    def test_never_touches_foreign_files(self):
        self._make(1000)
        mine = os.path.join(self.root, "note.txt")
        with open(mine, "w", encoding="utf-8") as fh:
            fh.write("keep me")
        sub = os.path.join(self.root, "sub")
        os.makedirs(sub)
        self.ac._prune_voice_uploads(self.root, keep=1)
        self.assertTrue(os.path.isfile(mine), "非上传文件被误删")
        self.assertTrue(os.path.isdir(sub), "子目录被误删")

    def test_non_audio_extension_is_ignored(self):
        # 名字像上传但扩展名不是音频：不属于这套清理的管辖范围
        odd = os.path.join(self.root, f"{uuid.uuid4().hex[:12]}-x.bin")
        with open(odd, "wb") as fh:
            fh.write(b"x")
        os.utime(odd, (1000, 1000))
        self.ac._prune_voice_uploads(self.root, keep=1)
        self.assertTrue(os.path.isfile(odd))

    def test_missing_dir_is_silent(self):
        # 清理失败不能让转写失败：目录不在就返回 0。
        self.assertEqual(
            self.ac._prune_voice_uploads(os.path.join(self.root, "nope"), keep=5), 0)

    def test_keep_zero_means_no_limit(self):
        for i in range(3):
            self._make(1000 + i)
        self.assertEqual(self.ac._prune_voice_uploads(self.root, keep=-1), 0)
        self.assertEqual(len(os.listdir(self.root)), 3)


if __name__ == "__main__":
    unittest.main()
