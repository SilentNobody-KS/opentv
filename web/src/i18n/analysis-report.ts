export const analysisReportLabels = {
  'en-US': {
    probing: 'Loading the analysis report…',
    down: 'The local OpenTV service is not answering (connection refused). It is usually still starting after a restart, or it was closed.',
    downHint: 'This page reloads itself as soon as the service is back. You can also open the report file directly.',
    retry: 'Retry now',
    openLocal: 'Open the report file',
    retrying: 'Waiting for the service…',
  },
  'zh-CN': {
    probing: '正在载入分析报告…',
    down: '画布台后台没响应（连接被拒绝）。通常是刚重启、服务还没起来，或者服务被关掉了。',
    downHint: '服务一回来本页会自己重新载入；也可以先直接打开报告文件看。',
    retry: '立即重试',
    openLocal: '打开报告文件',
    retrying: '正在等服务回来…',
  },
  'ja-JP': {
    probing: '分析レポートを読み込んでいます…',
    down: 'ローカルサービスが応答していません（接続が拒否されました）。再起動直後でまだ起動中か、サービスが閉じられています。',
    downHint: 'サービスが戻ると自動で再読み込みします。レポートファイルを直接開くこともできます。',
    retry: '今すぐ再試行',
    openLocal: 'レポートファイルを開く',
    retrying: 'サービスを待っています…',
  },
  'ko-KR': {
    probing: '분석 보고서를 불러오는 중…',
    down: '로컬 서비스가 응답하지 않습니다(연결이 거부됨). 보통 재시작 직후 아직 뜨는 중이거나 서비스가 종료된 상태입니다.',
    downHint: '서비스가 돌아오면 자동으로 다시 불러옵니다. 보고서 파일을 직접 열 수도 있습니다.',
    retry: '지금 재시도',
    openLocal: '보고서 파일 열기',
    retrying: '서비스를 기다리는 중…',
  },
};

export const analysisReportLocalPath = 'file:///D:/%E9%A1%B9%E7%9B%AE/openTV/OpenTV-%E9%A1%B9%E7%9B%AE%E5%88%86%E6%9E%90.html';
