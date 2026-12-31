# 사내 파일 공유 웹 서비스 설계안

사내 한 팀이 브라우저로 파일을 올리고, 목록에서 찾아 내려받는 서비스를 Windows 11에서 24시간 운영하는 것이 목표다.
**Node.js와 Fastify를 Windows 서비스로 실행한다.** 별도 DB 없이 목록 요청이 들어올 때마다 관리자가 지정한 공유 폴더를 직접 읽는다.

이 문서는 구현 전 설계안이다. 아래 경로와 서비스 설정은 배포 예시이며 실제 설치 환경에 맞춰 조정한다.

## 기술 선택

| 항목 | 제안 | 선택 이유 |
| --- | --- | --- |
| 서버 | Node.js LTS, TypeScript, Fastify | 파일 전송을 스트림으로 처리하고 웹 화면과 API를 한 프로세스에서 제공할 수 있다. |
| 화면 | HTML, CSS, JavaScript | 업로드, 목록 조회, 다운로드에 필요한 화면을 별도 프런트엔드 서버 없이 제공한다. |
| 저장소 | Windows 로컬 디스크의 NTFS 폴더 | 파일명, 크기, 수정 시각을 파일 시스템에서 읽을 수 있어 SQLite가 필요 없다. |
| 실행 관리 | WinSW | Windows 부팅 시 자동 시작하고 프로세스가 비정상 종료되면 다시 시작하도록 설정할 수 있다. |

Node.js와 [Java(Spring Boot)][spring] 모두 Windows 서비스로 운영할 수 있다.
두 기술에 대한 팀의 숙련도가 비슷하다고 보고, 파일 입출력이 중심인 이 서비스에는 Node.js를 제안한다.
[Node.js 스트림][streams]과 [Fastify의 파일 업로드 플러그인][multipart]을 조합하면
대용량 파일도 전체를 메모리에 올리지 않고 전송할 수 있다.
사내에 재사용할 Spring Boot 인증 모듈이나 배포 체계가 있다면 Java의 유지보수 비용이 더 낮을 수 있다.

## 공유 폴더 지정

서버 관리자가 **공유할 디렉터리 하나를 직접 지정**한다. 이미 파일이 들어 있는 폴더도 사용할 수 있다.
지정한 폴더 바로 아래의 일반 파일이 목록과 다운로드 대상이며, 새로 올린 파일도 그 위치에 저장한다.

예를 들어 `D:\팀 자료\공유`를 지정하면 기존의 `D:\팀 자료\공유\회의록.pdf`가 목록에 표시된다.
웹에서 `일정.xlsx`를 올리면 `D:\팀 자료\공유\일정.xlsx`로 저장된다. 별도 하위 폴더로 파일을 옮길 필요가 없다.

1. 폴더 안의 파일을 모두 팀에 공유해도 되는지 확인한다. Windows 서비스 계정에 목록 조회, 파일 읽기·쓰기와
   임시 폴더 생성 및 임시 파일 정리에 필요한 권한을 부여한다.
2. [WinSW 설정 예시](#winsw-서비스-등록-예시)처럼 `FileSharing.xml`에서 `SHARED_DIR`의 `value`에
   공유할 폴더의 [절대 경로][paths]를 입력한다. 로컬 드라이브 문자를 포함해야 한다.
3. 처음 설치할 때는 서비스를 시작한다. 경로를 변경할 때는 진행 중인 전송이 끝난 뒤
   관리자 권한으로 PowerShell을 열고 `FileSharing.exe`가 있는 폴더에서 `.\FileSharing.exe restart`를 실행한다.

재시작 후에는 새 폴더만 공유한다. 이전 폴더의 파일은 이동하거나 삭제하지 않는다.
웹 요청으로는 공유 경로를 변경할 수 없다.

서버는 시작할 때 [환경 변수][env] `SHARED_DIR`을 읽는다. 경로가 비어 있거나 상대 경로인 경우,
지정한 폴더가 없거나 접근 권한이 부족한 경우에는 원인을 로그에 남기고 시작을 중단한다.
다른 폴더를 대신 공유하거나 지정한 경로를 자동으로 만들지 않는다.

## SQLite 없이 파일 목록 관리하기

목록의 기준은 **공유 폴더에 실제로 있는 파일**이다. 예를 들어 관리자가 Windows 탐색기에서
`보고서.xlsx`를 `최종 보고서.xlsx`로 바꾸면 다음 조회에 새 이름이 표시된다.
DB에 같은 정보를 중복 저장하지 않으므로 파일과 DB 사이의 불일치를 처리할 필요가 없다.

[Node.js 파일 시스템 API][fs]로 다음 정보를 읽는다.

| 화면에 표시할 정보 | 조회 방법 |
| --- | --- |
| 파일명과 종류 | `readdir(path, { withFileTypes: true })`로 현재 폴더의 항목을 읽고 일반 파일만 고른다. |
| 크기 | `stat()`의 `size` 값을 바이트 단위로 읽는다. |
| 최종 수정 시각 | `stat()`의 `mtime`을 사용한다. |
| 생성 시각이 필요한 경우 | `stat()`의 `birthtime`을 사용한다. 파일 생성 시각은 웹 업로드 완료 시각과 다를 수 있다. |

목록 조회 시 파일 본문을 읽지 않는다. 조회 비용은 주로 폴더의 항목 수와 파일별 메타데이터 조회 횟수에 따라 늘어난다.
현재 폴더만 비동기로 읽고 동시에 실행하는 `stat()` 수를 제한한다. 초기에는 목록을 캐시하지 않는다.
조회 도중 파일이 사라지면 그 항목만 건너뛰고, 저장 폴더 자체에 접근할 수 없으면 오류를 알린다.

### 저장 방식을 다시 검토할 조건

- **목록 조회가 느려지면** 실제 파일 수와 동시 요청 수를 기준으로 응답 시간을 측정한다.
  조회 빈도가 높으면 짧은 시간 동안 목록을 캐시하고, 검색·정렬 비용이 크면 인덱스를 검토한다.
- **파일 시스템에 없는 정보가 필요해지면** SQLite 도입을 검토한다.
  업로더, 정확한 업로드 완료 시각, 다운로드 이력, 태그, 파일별 접근 권한이 대표적인 예다.
  특히 과거 업로더와 다운로드 이력은 파일만으로 복원할 수 없으므로 기록이 필요한 시점부터 수집한다.

## 파일 전송과 접근 제어

파일 읽기와 쓰기는 `FileStorageService`에 모아 웹 요청 처리 코드와 분리한다.
공유 폴더 안에 서버 전용 임시 폴더 `.file-sharing-tmp`를 둔다. 같은 이름의 파일이나 다른 용도의 폴더가
이미 있으면 내용을 건드리지 않고 관리자에게 설정 오류를 알린다.
모든 하위 폴더는 웹 조회와 다운로드에서 제외한다. 프로그램과 설정 파일, 로그는 공유 폴더 밖에 둔다.

```text
D:\팀 자료\공유\         SHARED_DIR
├── 회의록.pdf           기존 파일
├── 일정.xlsx            업로드가 끝난 파일
└── .file-sharing-tmp\   업로드 중인 임시 파일
```

1. **업로드** — `createWriteStream()`으로 서버 전용 임시 폴더에 저장한다.
   크기 제한을 지키고 쓰기가 끝난 파일만 공유 폴더 바로 아래로 옮긴다. 이름이 충돌하면 기존 파일을 보존하고 업로드를 거절한다.
   연결이 끊기거나 디스크가 가득 차면 해당 임시 파일을 정리한다. 재시작 시에는 서버가 만든 임시 파일만 정리한다.
2. **목록 조회** — 공유 폴더 바로 아래의 일반 파일에 대해 파일명, 크기, 수정 시각을 반환한다.
3. **다운로드** — 요청한 파일을 열고 `createReadStream()`으로 응답한다.
   목록 조회 후 파일이 삭제됐다면 해당 파일을 찾을 수 없다고 알린다.

[파일 업로드 보안 지침][owasp]에 따라 저장 폴더를 정적 웹 경로와 분리하고 세 작업 모두에서 팀원 권한을 확인한다.
웹 요청에서는 파일명만 받는다. [Windows 예약 이름과 금지 문자][names]를 검사하고
절대 경로와 상위·하위 폴더를 가리키는 요청을 거부한다.
공유 폴더와 임시 폴더의 실제 경로를 확인하고 심볼릭 링크나 정션을 통한 외부 접근을 차단한다.

## Windows 11에서 24시간 운영하기

[Windows 서비스][services]로 등록하면 사용자가 로그인하지 않아도 부팅 시 서버를 시작할 수 있다.
단일 PC에서는 업데이트로 재부팅하거나 장비에 장애가 생긴 동안 서비스가 중단된다.
재시작 설정은 프로세스 종료 후 복구를 돕지만, 서버가 실행 중인 채로 응답하지 않는 경우에는 별도 상태 점검이 필요하다.

- 전원 연결 시 [자동 절전과 최대 절전][power]을 끄고 [업데이트 재시작][updates]은 팀 사용이 적은 시간에 예약한다.
- 방화벽에서 사내 접속 범위를 제한한다. 서비스 계정에는 프로그램 실행과 설정 읽기를 허용하고
  쓰기·수정 권한은 지정한 공유 폴더와 로그 폴더로 제한한다.
- 여유 디스크 공간과 서비스 응답을 점검한다. 공유 파일과 운영 설정을 별도 저장소에 백업하고 복원 후 다운로드까지 확인한다.
  공유 경로를 변경하면 백업 대상도 갱신한다. 임시 폴더는 백업에서 제외한다.
- 배포 전 회사에 적용되는 [Windows 라이선스 조건][license]에서 서비스 용도와 접속 장치 수에 관한 허용 범위를 확인한다.

### WinSW 서비스 등록 예시

[WinSW 2.x][winsw] 실행 파일을 `FileSharing.exe`로 바꾸고 아래 [설정][xml]을 같은 폴더에 `FileSharing.xml`로 저장한다.
예시는 `C:\file-sharing-server` 아래에 빌드 결과 `app\server.js`와 의존성, `logs` 폴더가 있고,
서비스 계정 `LocalService`에 앞서 설명한 권한을 부여했다고 가정한다. `%BASE%`는 WinSW 실행 파일이 있는 폴더다.

```xml
<service>
  <id>FileSharing</id>
  <name>Team File Sharing</name>
  <executable>C:\Program Files\nodejs\node.exe</executable>
  <arguments>"%BASE%\app\server.js"</arguments>
  <workingdirectory>%BASE%</workingdirectory>
  <env name="SHARED_DIR" value="D:\팀 자료\공유"/>
  <startmode>Automatic</startmode>
  <onfailure action="restart" delay="10 sec"/>
  <serviceaccount>
    <domain>NT AUTHORITY</domain>
    <user>LocalService</user>
  </serviceaccount>
  <logpath>%BASE%\logs</logpath>
  <log mode="roll-by-size"/>
</service>
```

관리자 권한으로 PowerShell을 열고 다음 명령으로 서비스를 설치하고 시작한 뒤 상태를 확인한다.

```powershell
Set-Location 'C:\file-sharing-server'
.\FileSharing.exe install
.\FileSharing.exe start
.\FileSharing.exe status
```

## 구현 후 확인할 사항

- [ ] 한글과 공백이 있는 경로를 지정해도 기존 파일을 바로 내려받을 수 있고 새 파일도 지정한 폴더에 저장된다.
- [ ] 경로를 바꾸고 서비스를 재시작하면 이전 폴더는 웹에서 접근할 수 없고 원본 파일은 그대로 남는다.
- [ ] 경로 누락, 상대 경로, 존재하지 않는 폴더, 권한 부족 시 다른 폴더를 공유하지 않고 시작 실패 사유를 기록한다.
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
[env]: https://nodejs.org/api/process.html#processenv
[fs]: https://nodejs.org/api/fs.html
[owasp]: https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html
[names]: https://learn.microsoft.com/ko-kr/windows/win32/fileio/naming-a-file
[services]: https://learn.microsoft.com/ko-kr/windows/win32/services/services
[power]: https://support.microsoft.com/ko-kr/windows/experience/power-battery/power-settings-in-windows-11
[updates]: https://support.microsoft.com/ko-kr/windows/deployment/updates-lifecycle/windows-update-faq
[license]: https://www.microsoft.com/licensing/terms/ko-KR/product/WindowsDesktopOperatingSystem/all
[winsw]: https://github.com/winsw/winsw/tree/v2
[xml]: https://github.com/winsw/winsw/blob/v2/doc/xmlConfigFile.md
