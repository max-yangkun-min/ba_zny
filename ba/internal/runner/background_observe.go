package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"time"
)

var ErrBackgroundIdentity = errors.New("background task metadata changed")

// verifyProcess is for status reads. The notification scan only needs wrapper
// results or a confirmed startup failure, so it does not probe live commands.
func ObserveBackgroundTask(ctx context.Context, task BackgroundTask, command BackgroundCommand, verifyProcess bool) (BackgroundCompletion, bool, error) {
	readLocal := func() (backgroundSnapshot, bool, error) {
		root, err := taskRoot(task)
		if err != nil {
			return backgroundSnapshot{}, false, err
		}
		defer root.Close()
		notified, err := backgroundNotified(root)
		if err != nil || (notified && !verifyProcess) {
			return backgroundSnapshot{}, notified, err
		}
		snap, err := readBackgroundSnapshot(task.TaskID, func(name string) ([]byte, error) { return readSmall(root, name) })
		if err != nil {
			return snap, false, err
		}
		if snap.Meta.RunNonce != task.RunNonce {
			return snap, false, ErrBackgroundIdentity
		}
		return snap, notified, nil
	}
	snap, notified, err := readLocal()
	now := float64(time.Now().UnixNano()) / 1e9
	// A stale local mount may have only the original metadata. Confirm an
	// aged, PGID-less launch in its sandbox before classifying it.
	needsRemote := err != nil || (task.SandboxID != "" && snap.Result == nil && snap.PGID == 0 && now-snap.Meta.CreatedAt >= 20)
	if needsRemote && command != nil && (verifyProcess || !notified) {
		var files map[string]string
		files, err = remoteBackgroundFiles(ctx, task, command, false)
		if err == nil {
			snap, err = readBackgroundSnapshot(task.TaskID, func(name string) ([]byte, error) {
				if data, ok := files[name]; ok {
					return []byte(data), nil
				}
				return nil, os.ErrNotExist
			})
			_, remoteNotified := files["notified"]
			notified = notified || remoteNotified
		}
	}
	if err != nil {
		return BackgroundCompletion{}, false, err
	}
	if notified && !verifyProcess {
		return BackgroundCompletion{Task: task}, true, nil
	}
	if snap.Meta.RunNonce != task.RunNonce {
		return BackgroundCompletion{}, false, ErrBackgroundIdentity
	}
	if snap.Result != nil && snap.Result.RunNonce != task.RunNonce {
		snap.Result = nil
	}
	snap.setStatus("unknown", now)
	if verifyProcess && !snap.terminal() && snap.PGID != 0 && command != nil {
		probe := (BackgroundService{Command: command}).probe(ctx, snap, "")
		if ctx.Err() != nil {
			return BackgroundCompletion{}, false, ctx.Err()
		}
		if probe == "mismatch" {
			// The wrapper may have published its result as it exited.
			fresh, marked, readErr := readLocal()
			if readErr == nil {
				snap, notified = fresh, marked
			}
		}
		snap.setStatus(probe, now)
	}
	completion := BackgroundCompletion{Task: task, Status: snap.Status, FailureReason: snap.Failure}
	if snap.Result != nil {
		completion.ExitCode, completion.EndedAt = snap.Result.ExitCode, snap.Result.EndedAt
	} else if snap.Failure == "start_failed" {
		// The startup deadline is fixed, so an enqueue retry has the same
		// receipt even when there is no wrapper result timestamp.
		ended := task.CreatedAt + 20
		completion.EndedAt = &ended
	}
	return completion, notified, nil
}

// BSS exposes bounded sandbox commands even when its filesystem cannot be
// mounted by BA. Read only the existing control files in the bound sandbox.
func remoteBackgroundFiles(ctx context.Context, task BackgroundTask, command BackgroundCommand, mark bool) (map[string]string, error) {
	if !safeBackgroundID(task.TaskID) || task.RunNonce == "" || task.ContainerRoot == "" {
		return nil, errors.New("invalid background task identity")
	}
	script := fmt.Sprintf(`python3 - %s %s %s %s <<'PY'
import json, os, stat, sys, tempfile, time
root, task_id, nonce, mark = sys.argv[1:]
directory = os.path.join(os.path.realpath(root), task_id)
if os.path.realpath(directory) != directory:
    raise ValueError('background task directory changed')
def read(name, limit=8192):
    fd = os.open(os.path.join(directory, name), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as file:
        if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
            raise ValueError('invalid background control file')
        data = file.read(limit + 1)
    if len(data) > limit:
        raise ValueError('background control file is too large')
    return data.decode('utf-8')
identity = json.loads(read('meta.json', 65536))
if identity.get('id') != task_id or identity.get('run_nonce') != nonce:
    print('{"identity_mismatch":"true"}')
    sys.exit()
if mark == 'true':
    with tempfile.NamedTemporaryFile(mode='w', dir=directory, delete=False) as file:
        json.dump({'notified_at': time.time()}, file)
        file.flush()
        os.fsync(file.fileno())
    os.replace(file.name, os.path.join(directory, 'notified'))
    print('{}')
else:
    files = {'meta.json': json.dumps({key: identity[key] for key in ('id', 'run_nonce', 'created_at') if key in identity})}
    for name in ('pgid', 'result.json', 'result.synthesized.json', 'stop_request.json', 'notified'):
        try:
            files[name] = read(name)
        except FileNotFoundError:
            pass
    print(json.dumps(files, ensure_ascii=False))
PY`, backgroundQuote(task.ContainerRoot), backgroundQuote(task.TaskID), backgroundQuote(task.RunNonce), backgroundQuote(fmt.Sprint(mark)))
	output, err := command(ctx, script)
	if err != nil {
		return nil, err
	}
	var files map[string]string
	err = json.Unmarshal([]byte(output), &files)
	if files["identity_mismatch"] == "true" {
		return nil, ErrBackgroundIdentity
	}
	return files, err
}
