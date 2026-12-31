/**
 * A SYNTHETIC camera list answer, in two pages, shaped like a video platform's paged resource list. Made up for
 * tests; the product on site is not known yet (05 section 14, V-12). `deviceIp`, `userName` and `rtspUrl` are what
 * a real platform may send: the connector must drop them, because a stream reference carries no address and no
 * account. The addresses are from the documentation range 192.0.2.0/24.
 */
export interface SyntheticCameraRow {
  cameraIndexCode?: string;
  cameraName?: string;
  regionIndexCode?: string;
  status?: string;
  recordingEnabled?: boolean;
  recorderIndexCode?: string;
  channelNo?: string;
  deviceIp?: string;
  userName?: string;
  rtspUrl?: string;
}

export interface SyntheticCameraPage {
  code: string;
  msg: string;
  data: { total: number; pageNo: number; pageSize: number; list: SyntheticCameraRow[] };
}

export const SYNTHETIC_CAMERA_PAGES: SyntheticCameraPage[] = [
  {
    code: '0',
    msg: 'SUCCESS',
    data: {
      total: 4,
      pageNo: 1,
      pageSize: 3,
      list: [
        {
          cameraIndexCode: 'syn-cam-001',
          cameraName: 'Synthetic gate camera',
          regionIndexCode: 'syn-region-a',
          status: 'online',
          recordingEnabled: true,
          recorderIndexCode: 'syn-nvr-1',
          channelNo: '1',
          deviceIp: '192.0.2.10',
          userName: 'syn-operator',
          rtspUrl: 'rtsp://syn-operator:syn-secret@192.0.2.10:554/Streaming/Channels/102',
        },
        {
          cameraIndexCode: 'syn-cam-002',
          cameraName: 'Synthetic tower camera',
          regionIndexCode: 'syn-region-a',
          status: 'offline',
          recordingEnabled: false,
          recorderIndexCode: 'syn-nvr-1',
          channelNo: '2',
          deviceIp: '192.0.2.10',
        },
        // No recorder reference: listed, and cannot be opened.
        {
          cameraIndexCode: 'syn-cam-003',
          cameraName: 'Synthetic store camera',
          regionIndexCode: 'syn-region-b',
        },
      ],
    },
  },
  {
    code: '0',
    msg: 'SUCCESS',
    data: {
      total: 4,
      pageNo: 2,
      pageSize: 3,
      list: [
        {
          cameraIndexCode: 'syn-cam-004',
          cameraName: 'Synthetic yard camera',
          regionIndexCode: 'syn-region-b',
          status: 'online',
          recordingEnabled: true,
          recorderIndexCode: 'syn-nvr-2',
          channelNo: '1',
          deviceIp: '192.0.2.11',
        },
      ],
    },
  },
];
