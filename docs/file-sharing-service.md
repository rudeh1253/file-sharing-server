# 사내 파일 공유 웹 서비스 설계와 운영

사내 한 팀이 브라우저로 파일을 올리고, 목록에서 찾아 내려받는 서비스를 Windows 11에서 24시간 운영하는 것이 목표다.
**Node.js와 Fastify를 Windows 서비스로 실행한다.** 별도 DB 없이 목록 요청이 들어올 때마다 관리자가 지정한 공유 폴더를 직접 읽는다.

[설치와 로컬 실행](../README.md#실행하기) 후 아래 경로와 서비스 설정을 설치 환경에 맞춰 조정한다.

## 기술 선택

| 항목 | 구현 | 선택 이유 |
| --- | --- | --- |
| 서버 | Node.js 24 이상, TypeScript 7, Fastify 5 | 파일 전송을 스트림으로 처리하고 웹 화면과 API를 한 프로세스에서 제공할 수 있다. |
| 화면 | HTML, CSS, JavaScript | 업로드, 목록 조회, 다운로드에 필요한 화면을 별도 프런트엔드 서버 없이 제공한다. |
| 저장소 | Windows 로컬 디스크의 NTFS 폴더 | 파일명, 크기, 수정 시각을 파일 시스템에서 읽을 수 있어 SQLite가 필요 없다. |
| 실행 관리 | WinSW 2.x | Windows 부팅 시 자동 시작하고 프로세스가 비정상 종료되면 다시 시작하도록 설정할 수 있다. |

Node.js와 [Java(Spring Boot)][spring] 모두 Windows 서비스로 운영할 수 있다.
두 기술에 대한 팀의 숙련도가 비슷하다고 보고, 파일 입출력이 중심인 이 서비스에는 Node.js를 선택했다.
[Node.js 스트림][streams]과 [Fastify의 파일 업로드 플러그인][multipart]을 조합하면
대용량 파일도 전체를 메모리에 올리지 않고 전송할 수 있다.
사내에 재사용할 Spring Boot 인증 모듈이나 배포 체계가 있다면 Java의 유지보수 비용이 더 낮을 수 있다.

## 실행 설정

공유 경로는 실행 인자로만 전달한다. 나머지 설정은 프로세스 환경 변수로 받는다.
Node.js의 [`--env-file`][env-file]을 사용하면 프로그램 폴더의 `.env`에서 한 줄에 하나씩 `이름=값`으로 읽는다.
같은 이름의 프로세스 환경 변수가 있으면 그 값이 우선한다.

| 이름 | 기본값 | 용도 |
| --- | --- | --- |
| `TEAM_KEY` | 필수 | 32~256자의 팀 공용 접근 키. [초기 설정](../README.md#실행하기)에서 임의의 키를 생성한다. |
| `HOST` | `127.0.0.1` | 서버가 요청을 받을 주소. 다른 PC에서 접속하려면 서버의 사내망 IP를 지정한다. |
| `PORT` | `3000` | TCP 포트 번호(1~65535). |
| `MAX_UPLOAD_BYTES` | `1073741824` | 파일 하나의 최대 크기(바이트). 기본 1 GiB, 양의 정수만 허용한다. |
| `TLS_CERT_FILE`, `TLS_KEY_FILE` | 미설정 | HTTPS용 PEM 인증서 체인과 개인 키의 경로. 두 값을 함께 설정한다. |

기본 HTTP 주소는 같은 PC에서 시험할 때 사용한다. 사내망에 공개하기 전에 HTTPS를 설정하고
방화벽에서 허용할 접속 범위를 제한한다. 아래는 `TEAM_KEY`를 설정한 `.env`에 추가할 예시다.
인증서가 유효한 호스트 이름으로 접속한다. 공유 폴더 밖에 프로그램, `.env`, 인증서, 개인 키와 로그를 둔다.

```dotenv
HOST=192.168.10.25
PORT=8443
TLS_CERT_FILE=C:\file-sharing-secrets\server-chain.pem
TLS_KEY_FILE=C:\file-sharing-secrets\server-key.pem
```

접근 키는 팀에만 전달한다. 팀원이 빠지거나 키가 유출되면 키를 교체하고 서비스를 재시작한다.
모든 팀원이 같은 파일을 볼 수 있고 개인별 접근 권한이나 다운로드 이력은 저장하지 않는다.

## 공유 폴더 지정

서버 관리자는 Node.js 애플리케이션을 실행할 때 **`--shared-dir` 인자로 공유 폴더 하나를 지정**한다.
스크립트 이름 뒤에 `--shared-dir`과 로컬 드라이브의 [절대 경로][paths]를 차례로 쓴다.
공백이 있는 경로는 따옴표로 묶어 하나의 인자로 전달한다. 다음 예시는 `TEAM_KEY`가 환경 변수에 설정된 경우다.

```powershell
node .\app\server.js --shared-dir "D:\팀 자료\공유"
```

위 예시에서는 `D:\팀 자료\공유` 바로 아래의 일반 파일을 조회하고 내려받을 수 있다.
기존 파일 `회의록.pdf`도 목록에 표시되며, 웹에서 `일정.xlsx`를 올리면 `D:\팀 자료\공유\일정.xlsx`로 저장된다.

서버는 시작할 때 [`process.argv`][argv]에서 `--shared-dir` 값을 읽는다. 공유 경로는 이 인자로만 받는다.
인자나 경로 값이 빠졌거나 상대 경로인 경우, 폴더가 없거나 접근 권한이 부족한 경우에는 원인을 로그에 남기고 시작을 중단한다.
다른 폴더를 대신 공유하거나 지정한 경로를 자동으로 만들지 않는다. 웹 요청으로는 공유 경로를 변경할 수 없다.
시작 시 폴더를 읽고 빈 검사 파일을 만들어 실제 업로드와 같은 링크 생성 및 삭제 권한도 확인한다.

Windows 서비스로 실행할 때는 [WinSW 설정 예시](#winsw-서비스-등록-예시)처럼 `FileSharing.xml`의
`<arguments>`에 같은 인자를 넣는다. 경로를 변경하려면 `--shared-dir` 뒤의 경로를 수정하고 진행 중인 전송이 끝난 뒤
관리자 PowerShell에서 `FileSharing.exe`가 있는 폴더로 이동해 `.\FileSharing.exe restart`를 실행한다.
재시작 후에는 새 폴더만 공유한다. 이전 폴더의 파일은 이동하거나 삭제하지 않는다.

## 브라우저에서 공유하기

1. 로그인 화면에 팀 접근 키를 입력한다. 로그인하면 상단에 업로드 영역, 아래에 검색창과 파일 목록이 나타난다.
2. **파일 선택**을 누르거나 파일을 끌어다 놓는다. 여러 파일은 차례대로 전송한다.
   전송 취소나 오류가 발생하면 그 시점에 중단하고 먼저 저장된 파일은 유지한다.
3. 파일명을 검색하거나 파일명·크기·수정한 날짜를 눌러 정렬한다. 다른 팀원이 올린 파일은 **새로고침**으로 확인한다.
   모바일에서는 파일명 아래에 크기와 수정 시각이 표시된다.
4. 행 오른쪽의 다운로드 버튼을 누른다. 삭제된 파일이면 안내 메시지가 나타난다.
   공용 PC에서는 사용 후 **로그아웃**을 누른다.

## SQLite 없이 파일 목록 관리하기

목록의 기준은 **공유 폴더에 실제로 있는 파일**이다. 예를 들어 관리자가 Windows 탐색기에서
`보고서.xlsx`를 `최종 보고서.xlsx`로 바꾸면 다음 조회에 새 이름이 표시된다.
DB에 같은 정보를 중복 저장하지 않으므로 파일과 DB 사이의 불일치를 처리할 필요가 없다.

[Node.js 파일 시스템 API][fs]로 다음 정보를 읽는다.

| 화면에 표시할 정보 | 조회 방법 |
| --- | --- |
| 파일명과 종류 | `readdir(path, { withFileTypes: true })`로 현재 폴더의 항목을 읽고 일반 파일만 고른다. |
| 크기 | 링크를 따라가지 않는 `lstat()`의 `size` 값을 바이트 단위로 읽는다. |
| 최종 수정 시각 | `lstat()`의 `mtime`을 사용한다. |
| 생성 시각이 필요한 경우 | `stat()`의 `birthtime`을 사용한다. 파일 생성 시각은 웹 업로드 완료 시각과 다를 수 있다. |

목록 조회 시 파일 본문을 읽지 않는다. 조회 비용은 주로 폴더의 항목 수와 파일별 메타데이터 조회 횟수에 따라 늘어난다.
현재 폴더만 비동기로 읽고 목록 요청 하나당 동시에 실행하는 `lstat()` 수를 16개로 제한한다. 서버는 목록을 캐시하지 않는다.
조회 도중 파일이 사라지면 그 항목만 건너뛰고, 저장 폴더 자체에 접근할 수 없으면 오류를 알린다.

### 저장 방식을 다시 검토할 조건

- **목록 조회가 느려지면** 실제 파일 수와 동시 요청 수를 기준으로 응답 시간을 측정한다.
  조회 빈도가 높으면 짧은 시간 동안 목록을 캐시하고, 검색·정렬 비용이 크면 인덱스를 검토한다.
- **파일 시스템에 없는 정보가 필요해지면** SQLite 도입을 검토한다.
  업로더, 정확한 업로드 완료 시각, 다운로드 이력, 태그, 파일별 접근 권한이 대표적인 예다.
  특히 과거 업로더와 다운로드 이력은 파일만으로 복원할 수 없으므로 기록이 필요한 시점부터 수집한다.

## 파일 전송과 접근 제어

[`server.ts`](../src/server.ts)가 실행 설정을 읽고 [`app.ts`](../src/app.ts)에서 Fastify에 화면과 API를 등록한다.
[`session.ts`](../src/session.ts)가 로그인과 팀원 확인을 담당한다.
공유 파일 읽기와 쓰기는 [`FileStorageService`](../src/file-storage-service.ts)에 모아 웹 요청 처리 코드와 분리한다.
공유 폴더 안에 서버 전용 임시 폴더 `.file-sharing-tmp`를 둔다. 같은 이름의 파일이나 다른 용도의 폴더가
이미 있으면 내용을 건드리지 않고 관리자에게 설정 오류를 알린다.
모든 하위 폴더는 웹 조회와 다운로드에서 제외한다. 프로그램과 설정 파일, 로그는 공유 폴더 밖에 둔다.

```text
D:\팀 자료\공유\         --shared-dir로 지정한 폴더
├── 회의록.pdf           기존 파일
├── 일정.xlsx            업로드가 끝난 파일
└── .file-sharing-tmp\   업로드 중인 임시 파일
```

1. **업로드** — `createWriteStream()`으로 서버 전용 임시 폴더에 저장한다.
   크기 제한과 요청의 끝을 확인한 뒤 같은 NTFS 볼륨의 [하드 링크][hard-links]로 완성된 파일을 공개하고 임시 이름을 삭제한다.
   이름이 충돌하면 기존 파일을 보존하고 업로드를 거절한다. 연결이 끊기거나 디스크가 가득 차면 해당 임시 파일을 정리한다.
   재시작 시에는 임시 폴더의 `.owner`와 일치하고 작성 프로세스가 종료된 서버 임시 파일만 정리한다.
   표식이 없는 기존 폴더는 비어 있어도 사용하지 않는다.
2. **목록 조회** — 공유 폴더 바로 아래의 일반 파일에 대해 파일명, 크기, 수정 시각을 반환한다.
3. **다운로드** — 요청한 파일을 열고 `createReadStream()`으로 응답한다.
   목록 조회 후 파일이 삭제됐다면 해당 파일을 찾을 수 없다고 알린다.

[파일 업로드 보안 지침][owasp]에 따라 저장 폴더를 정적 웹 경로와 분리하고 세 작업 모두에서 팀원 권한을 확인한다.
웹 요청에서는 파일명만 받는다. [Windows 예약 이름과 금지 문자][names]를 검사하고
절대 경로와 상위·하위 폴더를 가리키는 요청을 거부한다.
공유 폴더와 임시 폴더의 실제 경로를 확인하고 심볼릭 링크나 정션을 통한 외부 접근을 차단한다.

### HTTP API

로그인 시 서버 메모리에 12시간 유효한 세션이 생성된다. 브라우저는 `HttpOnly`, `SameSite=Strict` 쿠키를 사용하며
HTTPS에서는 `Secure`도 설정한다. 로그아웃하면 해당 세션을 삭제하고 프로세스를 다시 시작하면 모든 세션이 만료된다.

| 요청 | 동작 |
| --- | --- |
| `POST /api/session` | JSON 본문 `{"key":"…"}`의 팀 접근 키를 확인하고 성공하면 세션 쿠키와 204를 반환한다. |
| `GET /api/session` | 현재 세션의 `authenticated` 값을 반환한다. |
| `DELETE /api/session` | 현재 세션을 종료한다. |
| `GET /api/files` | `files` 배열의 각 항목에 `name`, `size`(바이트), `mtime`(UTC ISO 8601)을 담고 `maxUploadBytes`를 함께 반환한다. |
| `POST /api/files` | `multipart/form-data`의 `file` 필드 하나를 받아 저장하고 201과 파일명을 반환한다. |
| `HEAD /api/files/:name` | 파일을 열 수 있는지 확인하고 파일 크기와 다운로드 헤더만 반환한다. |
| `GET /api/files/:name` | URL 인코딩한 파일명으로 요청하면 첨부 파일로 전송한다. |

파일 API는 로그인하지 않은 요청에 401을 반환한다. 잘못된 파일명은 400, 없는 파일은 404, 이름 충돌은 409,
용량 제한 초과는 413, 저장소 접근 오류는 503, 디스크 공간 부족은 507로 알린다.

## Windows 11에서 24시간 운영하기

[Windows 서비스][services]로 등록하면 사용자가 로그인하지 않아도 부팅 시 서버를 시작할 수 있다.
단일 PC에서는 업데이트로 재부팅하거나 장비에 장애가 생긴 동안 서비스가 중단된다.
재시작 설정은 프로세스 종료 후 복구를 돕지만, 서버가 실행 중인 채로 응답하지 않는 경우에는 별도 상태 점검이 필요하다.

- 전원 연결 시 [자동 절전과 최대 절전][power]을 끄고 [업데이트 재시작][updates]은 팀 사용이 적은 시간에 예약한다.
- 방화벽에서 사내 접속 범위를 제한한다. 공유 폴더의 파일을 모두 팀에 공개해도 되는지 확인한다.
- 서비스 계정에 프로그램 실행, 설정과 TLS 키 읽기, 공유 폴더 목록 조회, 파일 읽기·쓰기, 하드 링크 생성,
  검사 파일 삭제, 임시 폴더 생성 및 임시 파일 정리 권한을 부여한다.
  쓰기·수정 권한은 지정한 공유 폴더와 로그 폴더로 제한한다.
- 여유 디스크 공간과 서비스 응답을 점검한다. 공유 파일과 운영 설정을 별도 저장소에 백업하고 복원 후 다운로드까지 확인한다.
  공유 경로를 변경하면 백업 대상도 갱신한다. 임시 폴더는 백업에서 제외한다.
- 배포 전 회사에 적용되는 [Windows 라이선스 조건][license]에서 서비스 용도와 접속 장치 수에 관한 허용 범위를 확인한다.

### WinSW 서비스 등록 예시

1. `C:\file-sharing-server`에 빌드 결과 `app\` 전체, `package.json`, `package-lock.json`,
   [서비스 설정 예시](../FileSharing.example.xml)를 놓고 `npm ci --omit=dev`로 운영 의존성을 설치한다.
   `logs` 폴더와 [실행 설정](#실행-설정)을 담은 `.env`를 준비한다.
2. [WinSW 2.x][winsw] 실행 파일을 `FileSharing.exe`로 바꿔 같은 폴더에 놓는다.
   `FileSharing.example.xml`을 `FileSharing.xml`로 복사하고 Node.js 실행 파일과 공유 경로를 확인한다.
   [WinSW 설정][xml]의 `%BASE%`는 WinSW 실행 파일이 있는 폴더다.
3. 서비스 계정 `LocalService`에 앞서 설명한 권한을 부여한다. 일반 사용자는 설정을 수정할 수 없도록 한다.
   아래와 같은 인자로 PowerShell에서 먼저 시험하고 서버를 종료한 다음 서비스를 등록한다.

```powershell
Set-Location 'C:\file-sharing-server'
node --env-file=.env .\app\server.js --shared-dir "D:\팀 자료\공유"
```

관리자 권한으로 PowerShell을 열고 다음 명령으로 서비스를 설치하고 시작한 뒤 상태를 확인한다.

```powershell
Set-Location 'C:\file-sharing-server'
.\FileSharing.exe install
.\FileSharing.exe start
.\FileSharing.exe status
```

예시 설정은 부팅 시 자동으로 시작하고, 비정상 종료 시 10초 후 다시 시작하며
[`logs` 폴더에서 로그를 크기별로 순환][logging]한다. 시작 오류가 반복되면 `.\FileSharing.exe stop`으로 중지하고
`logs\FileSharing.err.log`에서 원인을 확인한 뒤 설정이나 권한을 수정한다.

## 구현 후 확인할 사항

`npm test`로 실행 인자 검사, 실제 HTTP 전송, 경로 방어, 충돌 및 중단 후 정리를 검증한다.
아래는 배포 환경별로 확인할 목록이다. Windows ACL, 실제 NTFS 정션과 WinSW의 부팅·장애 복구 동작은
Windows 테스트 PC에서도 확인한다.

- [ ] PowerShell에서 직접 실행할 때와 WinSW로 실행할 때 `--shared-dir "D:\팀 자료\공유"`가 같은 폴더를 가리킨다.
- [ ] `--shared-dir`을 생략하면 환경 변수에 공유 경로가 있어도 서버가 시작되지 않는다.
- [ ] 기존 파일을 바로 내려받을 수 있고 새 파일도 지정한 폴더에 저장된다.
- [ ] 경로를 바꾸고 서비스를 재시작하면 이전 폴더는 웹에서 접근할 수 없고 원본 파일은 그대로 남는다.
- [ ] 빈 경로, 상대 경로, 존재하지 않는 폴더, 권한 부족 시 다른 폴더를 공유하지 않고 시작 실패 사유를 기록한다.
- [ ] 웹 요청으로 공유 경로를 바꾸거나 임시 폴더의 파일에 접근할 수 없다.
- [ ] 한 팀원이 업로드한 파일을 다른 팀원이 목록에서 찾아 내려받았을 때 원본과 내용이 같다.
- [ ] 탐색기에서 파일명을 바꾸면 서버를 재시작하지 않아도 다음 조회에 새 이름이 표시된다.
- [ ] 업로드를 취소하거나 서비스가 중간에 종료돼도 미완성 파일이 목록과 다운로드에 노출되지 않는다.
- [ ] 같은 이름으로 동시에 업로드해도 먼저 저장된 파일의 내용이 유지된다.
- [ ] 팀 외 사용자의 요청과 저장 폴더 밖을 가리키는 요청이 거부된다.
- [ ] PC를 재부팅하고 로그인하기 전에 다른 PC에서 목록을 열고 기존 파일을 내려받을 수 있다.
- [ ] 테스트 환경에서 서버 프로세스가 오류로 종료되면 서비스가 자동으로 재시작되고 다시 요청에 응답한다.

[spring]: https://docs.spring.io/spring-boot/how-to/deployment/installing.html
[streams]: https://nodejs.org/api/stream.html
[multipart]: https://github.com/fastify/fastify-multipart
[paths]: https://learn.microsoft.com/ko-kr/dotnet/standard/io/file-path-formats
[argv]: https://nodejs.org/api/process.html#processargv
[env-file]: https://nodejs.org/docs/latest-v24.x/api/cli.html#--env-filefile
[fs]: https://nodejs.org/api/fs.html
[hard-links]: https://learn.microsoft.com/ko-kr/windows/win32/fileio/hard-links-and-junctions
[owasp]: https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html
[names]: https://learn.microsoft.com/ko-kr/windows/win32/fileio/naming-a-file
[services]: https://learn.microsoft.com/ko-kr/windows/win32/services/services
[power]: https://support.microsoft.com/ko-kr/windows/experience/power-battery/power-settings-in-windows-11
[updates]: https://support.microsoft.com/ko-kr/windows/deployment/updates-lifecycle/windows-update-faq
[license]: https://www.microsoft.com/licensing/terms/ko-KR/product/WindowsDesktopOperatingSystem/all
[winsw]: https://github.com/winsw/winsw/tree/v2
[xml]: https://github.com/winsw/winsw/blob/v2/doc/xmlConfigFile.md
[logging]: https://github.com/winsw/winsw/blob/v2/doc/loggingAndErrorReporting.md
