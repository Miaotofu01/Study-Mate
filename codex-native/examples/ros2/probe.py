"""ROS 2 Humble teaching probe. Only the teacher's code runs in WSL."""
import ast
import base64
import json
import math
import operator
import os
import secrets
import tempfile
import time

def formula(source):
    """Interpret arithmetic on four named inputs. No import, eval or student code execution."""
    tree = ast.parse(source)
    if len(tree.body) != 1 or not isinstance(tree.body[0], ast.FunctionDef):
        raise ValueError('请只提交 speed 函数')
    fun = tree.body[0]
    names = ['previous', 'current', 'dt', 'meters_per_tick']
    if (fun.name != 'speed' or [a.arg for a in fun.args.args] != names or
        len(fun.body) != 1 or not isinstance(fun.body[0], ast.Return) or
        fun.decorator_list or fun.args.defaults or fun.args.vararg or fun.args.kwarg or
        fun.args.kwonlyargs or fun.args.posonlyargs or fun.returns or any(a.annotation for a in fun.args.args)):
        raise ValueError('保留给定函数签名，函数体只写一条 return')
    expr = fun.body[0].value
    ops = {ast.Add:operator.add, ast.Sub:operator.sub, ast.Mult:operator.mul, ast.Div:operator.truediv}
    if expr is None or len(list(ast.walk(expr))) > 42:
        raise ValueError('请用一个简短算式')
    def calc(node, values):
        if isinstance(node, ast.Name) and node.id in values:
            return values[node.id]
        if isinstance(node, ast.BinOp) and type(node.op) in ops:
            return ops[type(node.op)](calc(node.left, values), calc(node.right, values))
        raise ValueError('只允许四个形参、括号和加减乘除，请检查未填项')
    return lambda *args: calc(expr, dict(zip(names, args)))

def run(stage, encoded):
    try:
        answer = base64.b64decode(encoded, validate=True).decode('utf-8-sig').strip()
        if stage == 'speed':
            speed = formula(answer)
            speed(0, 2, 0.1, 0.001)
            setting = 'reliable'
        else:
            config = json.loads(answer)
            if not isinstance(config,dict) or set(config) != {'reliability','depth'}:
                raise ValueError('只填 reliability 和 depth')
            setting = config['reliability']
            if setting not in ('reliable', 'best_effort') or type(config['depth'])!=int or config['depth']!=5:
                raise ValueError('请检查可靠性枚举和队列深度')
    except (SyntaxError, ValueError, ArithmeticError, TypeError) as exc:
        print('ANSWER_INVALID', str(exc)[:180])
        raise SystemExit(1)
    # Configure before importing the ROS libraries. No project overlay, no daemon.
    os.environ['ROS_LOCALHOST_ONLY'] = '1'
    os.environ['ROS_DOMAIN_ID'] = str(30 + secrets.randbelow(65))
    os.environ['ROS_LOG_DIR'] = tempfile.mkdtemp(prefix='sm-ros-')
    # -I ignores PYTHONPATH. Restore only the Humble installation, never a project overlay.
    import sys
    for directory in os.environ.get('PYTHONPATH','').split(os.pathsep):
        canonical = os.path.realpath(directory)
        if canonical.startswith('/opt/ros/humble/') and os.path.isdir(canonical):
            sys.path.insert(0,canonical)
    import rclpy
    from rclpy.qos import QoSProfile, ReliabilityPolicy, qos_check_compatible, QoSCompatibility
    from std_msgs.msg import Int32
    from rclpy.executors import SingleThreadedExecutor
    print('ROS', os.environ['ROS_DISTRO'], 'domain', os.environ['ROS_DOMAIN_ID'], 'localhost only')
    rclpy.init(args=[])
    executor = SingleThreadedExecutor()
    ns = '/sm_' + secrets.token_hex(5)
    pub_node = rclpy.create_node('encoder', namespace=ns, enable_rosout=False)
    sub_node = rclpy.create_node('monitor', namespace=ns, enable_rosout=False)
    executor.add_node(pub_node)
    executor.add_node(sub_node)
    try:
        reliable = ReliabilityPolicy.RELIABLE
        best = ReliabilityPolicy.BEST_EFFORT
        offered = QoSProfile(depth=5, reliability=reliable if stage=='speed' else best)
        def request(policy):
            return QoSProfile(depth=5, reliability=policy)
        pub = pub_node.create_publisher(Int32, 'ticks', offered)
        def until(condition, seconds):
            end = time.monotonic() + seconds
            while not condition() and time.monotonic() < end:
                executor.spin_once(timeout_sec=0.025)
            return condition()
        # Keep the bad endpoint as a negative control while the good one works.
        negative = []
        if stage == 'repair':
            incompat = qos_check_compatible(offered, request(reliable))
            if incompat[0] != QoSCompatibility.ERROR:
                raise RuntimeError('预设不兼容对照没有被中间件拒绝')
            control = sub_node.create_subscription(Int32,'ticks',lambda msg:negative.append(msg.data),request(reliable))
            if not until(lambda: pub_node.count_subscribers('ticks') >= 1, 4):
                raise RuntimeError('未发现对照订阅者')
            print('CONTROL discovered=yes offered=best_effort requested=reliable compatibility=ERROR')
        requested = request(reliable if setting=='reliable' else best)
        data, actual = [], []
        def callback(msg):
            if stage == 'speed' and data:
                actual.append(speed(data[-1], msg.data, 0.2, 0.002))
            data.append(msg.data)
        sub = sub_node.create_subscription(Int32, 'ticks', callback, requested)
        compat = qos_check_compatible(offered,requested)
        if compat[0] == QoSCompatibility.ERROR:
            print('FAIL 端点不兼容。分别列出发布者提供的可靠性与订阅者请求的可靠性。')
            raise SystemExit(1)
        if not until(lambda:pub.get_subscription_count()>=1 and sub_node.count_publishers('ticks')>=1, 6):
            raise RuntimeError('端点发现超时，请检查 WSL 和 RMW')
        values = [120,145,145,135,190]
        for i,tick in enumerate(values):
            pub.publish(Int32(data=tick))
            if not until(lambda:len(data)>i, 2):
                raise RuntimeError('消息未到达，禁止将环境失败当作答题错误')
        if negative or data!=values:
            raise RuntimeError('收包序列或负对照异常')
        print('DELIVERY type=std_msgs/msg/Int32 received=',data,'requested=',setting)
        if stage=='speed':
            print('SPEED m/s', [round(v,6) for v in actual])
            tests = list(zip(actual,[0.25,0,-0.1,0.55]))
            tests.extend([(speed(5,17,0.3,0.005),0.2),(speed(40,32,0.04,0.001),-0.2)])
            for index,(got,want) in enumerate(tests):
                if not math.isclose(got,want,rel_tol=1e-8,abs_tol=1e-9):
                    print('FAIL case',index+1,'got',round(got,6),'检查差分方向、采样间隔和单位')
                    raise SystemExit(1)
            print('PASS speed 6/6')
        else:
            print('PASS repair matched=5 control=0')
    except ArithmeticError as exc:
        print('FAIL 运算异常',type(exc).__name__)
        raise SystemExit(1)
    finally:
        executor.shutdown()
        sub_node.destroy_node()
        pub_node.destroy_node()
        rclpy.shutdown()
