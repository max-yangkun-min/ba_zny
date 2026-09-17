import argparse
import importlib.util
import json
import statistics
import tempfile
import time
from pathlib import Path
import sqlalchemy as sa
from blade_agent.host.operations_analytics import OperationsAnalyticsStore
from blade_agent.server.routes import admin_ops


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

parser = argparse.ArgumentParser()
parser.add_argument('baseline', type=Path, help='修改前的 admin_ops.py 路径')
args = parser.parse_args()
root = Path(__file__).resolve().parents[3]
fixture = load('ops_fixture', root / 'tests/test_admin_ops_queries.py')
before = load('blade_agent.server.routes.admin_ops_before', args.baseline)
with tempfile.TemporaryDirectory() as directory:
    store = OperationsAnalyticsStore(Path(directory) / 'sessions.db')
    fixture.seed(store, 200, 4)
    before._store = admin_ops._store = lambda: store
    engine = store._sessionmaker.kw['bind']
    report = {}
    for filtered in [False, True]:
        start = fixture.START if filtered else None
        end = fixture.END if filtered else None
        for name in ['overview','tasks','capabilities','issues','detours','compare','task_sessions','capability_sessions']:
            results = []
            measurements = []
            for module in [before, admin_ops]:
                def run():
                    fn = getattr(module, name)
                    args = ['任务A' if name == 'task_sessions' else '能力A'] if name.endswith('_sessions') else []
                    return fn(*args, start=start, end=end)
                timings = []
                for attempt in range(3):
                    statements = []
                    def capture(*args): statements.append(args[2])
                    sa.event.listen(engine, 'before_cursor_execute', capture)
                    begin = time.perf_counter()
                    result = run()
                    timings.append((time.perf_counter()-begin)*1000)
                    sa.event.remove(engine, 'before_cursor_execute', capture)
                results.append(result)
                measurements.append({'sql':len(statements),'ms':round(statistics.median(timings),2)})
            assert results[0] == results[1], (name, filtered, results)
            report[f'{name}:{"filtered" if filtered else "all"}'] = measurements
    print(json.dumps(report, indent=2))
