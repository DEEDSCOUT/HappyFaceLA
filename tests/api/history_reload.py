"""Run the locked pre-choice browser flow with app-owned history states."""
import json
import socket
from playwright.sync_api import sync_playwright
from prechoice_reload import SIZES, destination, run


class AppHistory:
    def __init__(self, browser, state):
        self.browser = browser
        self.state = state

    def new_context(self, **options):
        ctx = self.browser.new_context(**options)
        ctx.add_init_script("""(() => {
          const state = """ + json.dumps(self.state) + """;
          if(performance.getEntriesByType('navigation')[0]?.type !== 'reload')
            history.replaceState(state, '');
          addEventListener('load', () => {
            if(JSON.stringify(history.state)!==JSON.stringify(state))
              throw Error('Application history changed');
          });
        })();""")
        return ctx


def main():
    target = destination()
    failed = 0
    states = ([2], 'step-two', 0, False)
    with socket.socket() as sink, sync_playwright() as pw:
        sink.bind(('127.0.0.1', 0))
        flags = ['--disable-background-networking', '--disable-sync', '--disable-component-update',
                 '--disable-extensions', '--no-pings', '--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND',
                 '--proxy-server=http://127.0.0.1:' + str(sink.getsockname()[1]), '--proxy-bypass-list=<-loopback>']
        with pw.chromium.launch(channel='chrome', args=flags) as browser:
            print('Offline Chrome', browser.version, flush=True)
            for view in SIZES:
                for state in states:
                    try:
                        run(AppHistory(browser, state), target, view, 'unchosen')
                    except Exception as exc:
                        failed += 1
                        print('FAIL', view[0], type(state).__name__,
                              str(exc) if type(exc) is AssertionError else type(exc).__name__, flush=True)
    count = len(SIZES) * len(states)
    print('app-owned-history', count - failed, '/', count)
    return int(bool(failed))


if __name__ == '__main__':
    raise SystemExit(main())
