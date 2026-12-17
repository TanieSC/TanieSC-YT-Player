using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Windows.Media;
using System.Windows.Threading;

namespace TanieSC_YT_Player.Services
{
    public sealed class IntermissionPlayer : IDisposable
    {
        private const int FadeInMs = 700;
        private const int FadeOutMs = 450;

        private readonly MediaPlayer _player = new();
        private readonly List<string> _playlist = new();
        private readonly Random _rng = new();

        private readonly DispatcherTimer _fadeTimer;
        private double _fadeFrom;
        private double _fadeTo;
        private long _fadeStartMs;
        private int _fadeDurationMs;
        private Action? _fadeOnDone;

        private int _index = -1;
        private bool _shuffle;
        private bool _loop = true;
        private bool _isPlaying;
        private bool _paused;

        // True while a fade-out (Stop) is in progress. Makes Stop() idempotent:
        // a second Stop() during the fade does nothing, so the Playing-state
        // handler can't cancel the fade mid-ramp.
        private bool _stopping;

        // Open() is async — Play() must wait for MediaOpened.
        private bool _playRequested;
        private string _currentFile = "";

        private double _volume = 0.3;

        public event Action<string>? TrackChanged;
        public event Action<string>? ErrorOccurred;

        public bool IsPlaying => _isPlaying;
        public int Count => _playlist.Count;

        public string? CurrentFile =>
            _index >= 0 && _index < _playlist.Count ? _playlist[_index] : null;

        public IntermissionPlayer()
        {
            _player.MediaOpened += OnMediaOpened;
            _player.MediaEnded += OnMediaEnded;
            _player.MediaFailed += OnMediaFailed;

            _fadeTimer = new DispatcherTimer(DispatcherPriority.Render)
            {
                Interval = TimeSpan.FromMilliseconds(15)
            };
            _fadeTimer.Tick += OnFadeTick;
        }

        // ── Configuration ──────────────────────────────────────────────

        public void SetVolume(double volume0to1)
        {
            _volume = Math.Clamp(volume0to1, 0.0, 1.0);
            if (_isPlaying) FadeTo(_volume, 120);
        }

        public void SetShuffle(bool shuffle) => _shuffle = shuffle;
        public void SetLoop(bool loop) => _loop = loop;

        // ── Folder scanning ────────────────────────────────────────────

        public void ScanFolder(string folder)
        {
            _playlist.Clear();
            _index = -1;

            if (string.IsNullOrWhiteSpace(folder) || !Directory.Exists(folder))
                return;

            var exts = new[] { ".mp3", ".wav", ".wma", ".m4a", ".aac" };

            try
            {
                foreach (var f in Directory.EnumerateFiles(folder)
                                            .Where(f => exts.Contains(
                                                Path.GetExtension(f).ToLowerInvariant()))
                                            .OrderBy(f => f, StringComparer.OrdinalIgnoreCase))
                {
                    _playlist.Add(f);
                }
            }
            catch { }
        }

        // ── Transport ──────────────────────────────────────────────────

        public void Play()
        {
            if (_playlist.Count == 0) return;

            // A Stop() fade-out is still running — abort it and take over.
            _stopping = false;

            // Resume from pause: source still loaded.
            if (_paused && _player.Source is not null)
            {
                try
                {
                    _isPlaying = true;
                    _paused = false;
                    _playRequested = false;
                    _player.Play();
                    FadeTo(_volume, FadeInMs);
                }
                catch (Exception ex)
                {
                    _isPlaying = false;
                    ErrorOccurred?.Invoke(ex.Message);
                }
                return;
            }

            if (_isPlaying || _playRequested) return;

            if (_index < 0 || _index >= _playlist.Count)
                _index = 0;

            PlayCurrent();
        }

        public void Pause()
        {
            if (!_isPlaying) return;
            _isPlaying = false;
            _paused = true;
            FadeTo(0, FadeOutMs, () => { try { _player.Pause(); } catch { } });
        }

        public void Stop(bool advance = false)
        {
            _paused = false;
            _playRequested = false;

            if (_stopping) return;

            if (advance && _playlist.Count > 1)
                _index = PickNextIndex();

            if (!_isPlaying)
            {
                CancelFade();
                _player.Volume = 0;
                try { _player.Stop(); _player.Close(); } catch { }
                return;
            }

            _stopping = true;
            _isPlaying = false;
            FadeTo(0, FadeOutMs, () =>
            {
                _stopping = false;
                try { _player.Stop(); _player.Close(); } catch { }
            });
        }

        public void StopImmediate()
        {
            _stopping = false;
            _playRequested = false;
            CancelFade();
            _player.Volume = 0;
            try { _player.Stop(); _player.Close(); } catch { }
            _isPlaying = false;
            _paused = false;
        }

        public void Next()
        {
            if (_playlist.Count == 0) return;
            _index = PickNextIndex();
            PlayCurrent();
        }

        // ── Internal ───────────────────────────────────────────────────

        private int PickNextIndex()
        {
            if (_playlist.Count == 1) return 0;
            if (_shuffle) return _rng.Next(_playlist.Count);
            return (_index + 1) % _playlist.Count;
        }

        private void PlayCurrent()
        {
            if (_index < 0 || _index >= _playlist.Count) return;

            var file = _playlist[_index];

            try
            {
                _stopping = false;
                CancelFade();
                _playRequested = true;
                _currentFile = file;
                _player.Volume = 0;
                _player.Open(new Uri(file, UriKind.Absolute));
                // Playback starts in OnMediaOpened — Open is async.
            }
            catch (Exception ex)
            {
                _playRequested = false;
                _isPlaying = false;
                ErrorOccurred?.Invoke(ex.Message);
            }
        }

        private void OnMediaOpened(object? sender, EventArgs e)
        {
            if (!_playRequested) return;
            _playRequested = false;

            try
            {
                _player.Play();
                _isPlaying = true;
                _paused = false;
                FadeTo(_volume, FadeInMs);
                TrackChanged?.Invoke(_currentFile);
            }
            catch (Exception ex)
            {
                _isPlaying = false;
                ErrorOccurred?.Invoke(ex.Message);
            }
        }

        private void CancelFade()
        {
            _fadeTimer.Stop();
            _fadeOnDone = null;
        }

        private void FadeTo(double target, int ms, Action? onDone = null)
        {
            target = Math.Clamp(target, 0.0, 1.0);
            CancelFade();

            if (ms <= 0)
            {
                _player.Volume = target;
                onDone?.Invoke();
                return;
            }

            _fadeFrom = Math.Clamp(_player.Volume, 0.0, 1.0);
            _fadeTo = target;
            _fadeDurationMs = ms;
            _fadeStartMs = Environment.TickCount64;
            _fadeOnDone = onDone;

            if (Math.Abs(_fadeFrom - _fadeTo) < 0.001)
            {
                _player.Volume = _fadeTo;
                var cb = _fadeOnDone;
                _fadeOnDone = null;
                cb?.Invoke();
                return;
            }

            _fadeTimer.Start();
        }

        private void OnFadeTick(object? sender, EventArgs e)
        {
            var elapsed = Environment.TickCount64 - _fadeStartMs;
            double t = _fadeDurationMs > 0
                ? Math.Clamp((double)elapsed / _fadeDurationMs, 0.0, 1.0)
                : 1.0;

            double eased = t < 0.5
                ? 2.0 * t * t
                : 1.0 - Math.Pow(-2.0 * t + 2.0, 2.0) / 2.0;

            _player.Volume = Math.Clamp(
                _fadeFrom + (_fadeTo - _fadeFrom) * eased, 0.0, 1.0);

            if (t >= 1.0)
            {
                _fadeTimer.Stop();
                _player.Volume = _fadeTo;
                var cb = _fadeOnDone;
                _fadeOnDone = null;
                cb?.Invoke();
            }
        }

        private void OnMediaEnded(object? sender, EventArgs e)
        {
            _isPlaying = false;
            _playRequested = false;

            // Fade-out in progress — do NOT auto-advance to the next track.
            if (_stopping) return;

            if (_loop && _playlist.Count > 0)
                Next();
        }

        private void OnMediaFailed(object? sender, ExceptionEventArgs e)
        {
            _isPlaying = false;
            _playRequested = false;
            _stopping = false;
            CancelFade();
            ErrorOccurred?.Invoke(e.ErrorException?.Message ?? "media failed");
        }

        public void Dispose()
        {
            _player.MediaOpened -= OnMediaOpened;
            _player.MediaEnded -= OnMediaEnded;
            _player.MediaFailed -= OnMediaFailed;
            _fadeTimer.Tick -= OnFadeTick;
            _fadeTimer.Stop();
            StopImmediate();
        }
    }
}